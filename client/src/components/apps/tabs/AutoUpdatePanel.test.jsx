import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AutoUpdatePanel from './AutoUpdatePanel';
import toast from '../../ui/Toast';

const { mockPatch, mockGetStatus } = vi.hoisted(() => ({ mockPatch: vi.fn(), mockGetStatus: vi.fn() }));
vi.mock('../../../services/apiSystem.js', () => ({
  patchSettingsSlice: mockPatch,
  getAutoUpdateStatus: mockGetStatus,
}));
vi.mock('../../ui/Toast');
const handlers = new Map();
vi.mock('../../../services/socket', () => ({
  default: {
    on: (event, handler) => handlers.set(event, handler),
    off: (event, handler) => { if (handlers.get(event) === handler) handlers.delete(event); },
  },
}));
afterEach(() => { cleanup(); vi.useRealTimers(); });


const status = (overrides = {}) => ({
  config: { enabled: true, channel: 'release', minIntervalHours: 6, resolveBlockersWithAgent: true },
  runtime: { lastRunAt: null, lastSkip: null },
  repo: { ready: true, branch: 'main', defaultBranch: 'main' },
  activity: { idle: true, blockers: [] },
  ...overrides,
});
const showing = (overrides) => mockGetStatus.mockReturnValue(status(overrides));

beforeEach(() => {
  mockPatch.mockReset();
  mockGetStatus.mockReset();
  mockPatch.mockResolvedValue({});
});

describe('AutoUpdatePanel', () => {
  it('renders nothing until the server has sent an effective config', async () => {
    mockGetStatus.mockReturnValue(undefined);
    const { container } = render(<AutoUpdatePanel />);
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it('shows a failed read with a Retry instead of leaving the panel out', async () => {
    mockGetStatus.mockRejectedValueOnce(new Error('status down')).mockResolvedValue(status());
    render(<AutoUpdatePanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load automatic updates — status down');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Automatic updates')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('rereads when the maintenance journal changes', async () => {
    showing();
    render(<AutoUpdatePanel />);
    await screen.findByText('Automatic updates');
    showing({ runtime: { lastRunAt: null, lastSkip: { reason: 'update-in-progress' } } });
    await act(async () => { handlers.get('maintenance:changed')(); });
    expect(await screen.findByText(/An update is already running/)).toBeInTheDocument();
  });

  it('saves a channel change through the settings slice', async () => {
    showing();
    render(<AutoUpdatePanel />);
    await userEvent.click(await screen.findByLabelText(/origin\/main/));
    expect(mockPatch).toHaveBeenCalledWith('autoUpdate', expect.objectContaining({ channel: 'main', enabled: true }), { silent: true });
  });

  // An unattended updater that simply never runs is indistinguishable from a
  // broken one, so whatever gate it is sitting behind has to be on screen.
  it('says what the scheduler is waiting for', async () => {
    showing({
      activity: { idle: false, blockers: [{ kind: 'media-running:video', label: '2 video renders running', count: 2 }] },
      runtime: { lastRunAt: null, lastSkip: { reason: 'busy', detail: '2 video renders running', at: new Date().toISOString() } },
    });
    render(<AutoUpdatePanel />);
    expect(await screen.findByText(/Busy: 2 video renders running/)).toBeInTheDocument();
    expect(screen.getByText(/Waiting for running work to finish/)).toBeInTheDocument();
  });

  it('tells the user a major release is waiting for them to update by hand', async () => {
    showing({
      runtime: { lastRunAt: null, lastSkip: { reason: 'major-release', detail: 'v3.0.0 is a major release; read the release notes and update manually from the Update tab' } },
    });
    render(<AutoUpdatePanel />);
    expect(await screen.findByText(/A major release needs you to update by hand — v3\.0\.0 is a major release/)).toBeInTheDocument();
  });

  it('surfaces a checkout that is not ready to update', async () => {
    showing({
      repo: { ready: false, needsAgent: true, branch: 'feature/x', defaultBranch: 'main', summary: 'the working tree has uncommitted changes' },
    });
    render(<AutoUpdatePanel />);
    expect(await screen.findByText(/the working tree has uncommitted changes/)).toBeInTheDocument();
    expect(screen.getByText(/An agent will be queued to resolve it/)).toBeInTheDocument();
  });

  it('hides the configuration while the feature is off', async () => {
    showing({
      config: { enabled: false, channel: 'release', minIntervalHours: 6, resolveBlockersWithAgent: true },
    });
    render(<AutoUpdatePanel />);
    expect(screen.queryByLabelText(/origin\/main/)).not.toBeInTheDocument();
    expect(await screen.findByLabelText(/Off/)).toBeInTheDocument();
  });
});

it('refreshes on events and recovery once, never periodically, and cleans up', async () => {
  vi.useFakeTimers();
  showing();
  const view = render(<AutoUpdatePanel />);
  await act(async () => {});
  expect(mockGetStatus).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(mockGetStatus).toHaveBeenCalledTimes(1);
  showing({ runtime: { lastSkip: { reason: 'cooldown', detail: '60 minutes left' } } });
  await act(async () => {
    handlers.get('portos:auto-update:changed')({});
    handlers.get('system:activity')({});
  });
  expect(mockGetStatus).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/60 minutes left/)).toBeInTheDocument();
  await act(async () => { handlers.get('connect')(); });
  expect(mockGetStatus).toHaveBeenCalledTimes(3);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => { handlers.get('system:activity')({}); });
  expect(mockGetStatus).toHaveBeenCalledTimes(3);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(mockGetStatus).toHaveBeenCalledTimes(4);
  view.unmount();
  expect(handlers.size).toBe(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(mockGetStatus).toHaveBeenCalledTimes(4);
});

it('keeps a successful save ahead of an older pending status response', async () => {
  showing();
  render(<AutoUpdatePanel />);
  await screen.findByLabelText(/origin\/main/);
  let finishOld;
  mockGetStatus.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
  await act(async () => { handlers.get('system:activity')({}); });
  const saved = { ...status().config, channel: 'main' };
  mockPatch.mockResolvedValue({ autoUpdate: saved });
  mockGetStatus.mockReturnValue(status({ config: saved }));
  await userEvent.click(screen.getByLabelText(/origin\/main/));
  expect(screen.getByLabelText(/origin\/main/)).toBeChecked();
  await act(async () => { finishOld(status()); });
  expect(screen.getByLabelText(/origin\/main/)).toBeChecked();
});

describe('a tap that leaves the hours field and presses another setting', () => {
  // Answers each save by hand, the way a slow server would.
  const holdSaves = () => {
    const held = [];
    let stored = status().config;
    mockGetStatus.mockImplementation(() => Promise.resolve(status({ config: stored })));
    mockPatch.mockImplementation((_slice, sent) => new Promise((resolve, reject) => {
      held.push({
        accept: () => act(async () => { stored = sent; resolve({ autoUpdate: sent }); }),
        refuse: () => act(async () => { reject(new Error('disk full')); }),
      });
    }));
    return held;
  };
  const sent = () => mockPatch.mock.calls.map(([, { minIntervalHours, channel }]) => [minIntervalHours, channel]);
  const editHoursThenChannel = async () => {
    const hours = await screen.findByRole('spinbutton');
    await userEvent.clear(hours);
    await userEvent.type(hours, '48');
    await userEvent.click(screen.getByLabelText(/origin\/main/));
  };
  const expectForm = (hours, channel) => {
    expect(screen.getByRole('spinbutton')).toHaveValue(hours);
    expect(screen.getByLabelText(channel)).toBeChecked();
  };

  it('saves both in order and never shows the old values in between', async () => {
    const held = holdSaves();
    render(<AutoUpdatePanel />);
    await editHoursThenChannel();
    expect(sent()).toEqual([[48, 'release']]);
    expectForm(48, /origin\/main/);
    await held[0].accept();
    expect(sent()).toEqual([[48, 'release'], [48, 'main']]);
    expectForm(48, /origin\/main/);
    await held[1].accept();
    expectForm(48, /origin\/main/);
  });

  it('still saves the second change, without the hours, when the first save fails', async () => {
    const held = holdSaves();
    render(<AutoUpdatePanel />);
    await editHoursThenChannel();
    await held[0].refuse();
    expect(toast.error).toHaveBeenCalledWith('Could not save automatic updates: disk full');
    expect(sent()).toEqual([[48, 'release'], [6, 'main']]);
    await held[1].accept();
    expectForm(6, /origin\/main/);
  });
});
