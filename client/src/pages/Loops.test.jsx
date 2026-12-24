import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../services/apiLoops.js', () => ({
  getLoops: vi.fn(() => Promise.resolve([])),
  getLoopProviders: vi.fn(() => Promise.resolve({ providers: [] })),
  createLoop: vi.fn(() => Promise.resolve({})),
  updateLoop: vi.fn(),
  stopLoop: vi.fn(() => Promise.resolve({})),
  resumeLoop: vi.fn(() => Promise.resolve({})),
  deleteLoop: vi.fn(() => Promise.resolve({})),
  triggerLoop: vi.fn(() => Promise.resolve({})),
}));

vi.mock('../services/socket', () => ({
  default: { connected: true, on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

vi.mock('../components/ui/Toast');

import Loops from './Loops';
import socket from '../services/socket';
import { createLoop, deleteLoop, getLoops, getLoopProviders, stopLoop, triggerLoop, updateLoop } from '../services/apiLoops.js';
import toast from '../components/ui/Toast';

describe('Loops action feedback (#8621)', () => {
  const runningLoop = {
    id: 'loop-1', name: 'Example loop', isRunning: true, intervalMs: 60_000,
    currentIteration: 0, lastRun: null,
  };

  it('disables Run now while an iteration is executing', async () => {
    getLoops.mockResolvedValueOnce([{ ...runningLoop, isExecuting: true }]);
    render(<Loops />);
    const run = await screen.findByRole('button', { name: 'Run now' });
    expect(run).toBeDisabled();
    expect(run).toHaveAttribute('title', 'An iteration is running');
  });

  it('exposes expanded state and keeps row actions outside its disclosure button', async () => {
    getLoops.mockResolvedValueOnce([runningLoop]);
    const user = userEvent.setup();
    render(<Loops />);

    const disclosure = await screen.findByRole('button', { name: /^Example loop/ });
    const run = screen.getByRole('button', { name: 'Run now' });
    for (const action of [
      disclosure, run, screen.getByRole('button', { name: 'Stop' }),
      screen.getByRole('button', { name: 'Delete' }), screen.getByRole('button', { name: 'Edit' }),
    ]) {
      expect(action.parentElement.closest('button, [role="button"], [role="link"]')).toBeNull();
    }
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    disclosure.focus();
    await user.keyboard('[Space]');
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Live Output')).toBeInTheDocument();

    run.focus();
    await user.keyboard('{Enter}');
    expect(triggerLoop).toHaveBeenCalledExactlyOnceWith('loop-1');
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');

    disclosure.focus();
    await user.keyboard('{Enter}');
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Live Output')).not.toBeInTheDocument();
  });

  it('requires confirmation before deleting a loop and leaves its details collapsed', async () => {
    getLoops.mockResolvedValueOnce([runningLoop]);
    render(<Loops />);

    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(deleteLoop).not.toHaveBeenCalled();
    expect(screen.queryByText('Live Output')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(deleteLoop).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(deleteLoop).toHaveBeenCalledExactlyOnceWith('loop-1');
    expect(screen.queryByText('Live Output')).not.toBeInTheDocument();
  });

  it('does not report success when a rendered action request fails', async () => {
    getLoops.mockResolvedValueOnce([runningLoop]);
    stopLoop.mockRejectedValueOnce(new Error('Request failed'));
    toast.success.mockClear();
    render(<Loops />);

    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }));

    await waitFor(() => expect(stopLoop).toHaveBeenCalledWith('loop-1'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('reports success after a rendered action request resolves', async () => {
    getLoops.mockResolvedValueOnce([runningLoop]);
    stopLoop.mockResolvedValueOnce({});
    toast.success.mockClear();
    render(<Loops />);

    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Loop stopped'));
  });
});

describe('Loops reconnect resubscribe (#8110)', () => {
  // The server rebuilds an empty per-socket subscriber Set on every reconnect
  // (restart, self-update, sleep, a network blip). Without a reconnect-driven
  // re-subscribe, the live output and status streams went silent for the rest
  // of the tab's life after the first reconnect.
  it('re-subscribes loops:* and refetches the list on a socket reconnect', async () => {
    render(<Loops />);
    await screen.findByText('No loops yet');
    expect(socket.emit).toHaveBeenCalledWith('loops:subscribe');
    const getLoopsCalls = getLoops.mock.calls.length;

    const connectHandler = socket.on.mock.calls.find(([event]) => event === 'connect')?.[1];
    expect(connectHandler).toBeTypeOf('function');
    socket.emit.mockClear();
    await act(async () => connectHandler());

    expect(socket.emit).toHaveBeenCalledWith('loops:subscribe');
    await waitFor(() => expect(getLoops.mock.calls.length).toBeGreaterThan(getLoopsCalls));
  });
});

describe('Loops new-loop form label associations', () => {
  it('pairs the Interval label with the custom-interval input via explicit htmlFor/id', async () => {
    render(<Loops />);
    const input = await screen.findByLabelText('Interval');
    const label = screen.getByText('Interval');
    expect(input.tagName).toBe('INPUT');
    expect(input.getAttribute('placeholder')).toBe('custom');
    // Prove the explicit htmlFor/id pairing (not merely an aria-label match).
    expect(input.id).toBeTruthy();
    expect(label.getAttribute('for')).toBe(input.id);
  });
});

it('preserves the submitted prompt and prevents whitespace-only submissions', async () => {
  const user = userEvent.setup();
  render(<Loops />);
  const input = await screen.findByLabelText('Loop prompt');
  const start = screen.getByRole('button', { name: 'Start Loop' });

  await user.click(input);
  await user.paste('  \t\n');
  expect(start).toBeDisabled();
  await user.click(start);
  expect(createLoop).not.toHaveBeenCalled();

  const prompt = '    example\n\n';
  await user.clear(input);
  await user.paste(prompt);
  await user.click(start);
  expect(createLoop).toHaveBeenCalledWith(expect.objectContaining({ prompt }));
});

describe('Loops index empty state', () => {
  it('offers a call to action that focuses the new-loop prompt', async () => {
    render(<Loops />);
    expect(await screen.findByText('No loops yet')).toBeInTheDocument();
    const cta = screen.getByRole('button', { name: 'Describe your first loop' });
    await userEvent.click(cta);
    expect(screen.getByLabelText('Loop prompt')).toHaveFocus();
  });
});

describe('Loops initial list loading', () => {
  it('keeps the create form hidden until the first list read succeeds', async () => {
    let resolveLoops;
    getLoops.mockReturnValueOnce(new Promise(resolve => { resolveLoops = resolve; }));
    render(<Loops />);

    const status = screen.getByRole('status', { name: 'Loading loops' });
    expect(status).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByLabelText('Loop prompt')).not.toBeInTheDocument();

    await act(async () => resolveLoops([]));
    expect(await screen.findByText('No loops yet')).toBeInTheDocument();
    expect(screen.getByLabelText('Loop prompt')).toBeInTheDocument();
  });

  it('shows a retryable error instead of inviting a new loop, then recovers on retry', async () => {
    getLoops.mockRejectedValueOnce(new Error('Network unavailable')).mockResolvedValueOnce([]);
    toast.error.mockClear();
    render(<Loops />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load loops — Network unavailable');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('No loops yet')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Loop prompt')).not.toBeInTheDocument();
    expect(getLoops).toHaveBeenCalledWith({ silent: true });
    expect(toast.error).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No loops yet')).toBeInTheDocument();
    expect(screen.getByLabelText('Loop prompt')).toBeInTheDocument();
  });

  it('renders cards after a successful non-empty list load', async () => {
    getLoops.mockResolvedValueOnce([{
      id: 'loop-loaded', name: 'Loaded loop', isRunning: false, intervalMs: 60_000,
      currentIteration: 0, lastRun: null,
    }]);
    render(<Loops />);

    expect(await screen.findByText('Loaded loop')).toBeInTheDocument();
    expect(screen.queryByText('No loops yet')).not.toBeInTheDocument();
  });
});


describe('Loops refresh errors with retained data', () => {
  it('keeps the form and previously loaded list visible while showing a refresh error', async () => {
    getLoops.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Refresh failed'));
    render(<Loops />);

    expect(await screen.findByText('No loops yet')).toBeInTheDocument();
    expect(screen.getByLabelText('Loop prompt')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load loops — Refresh failed');
    expect(screen.getByText('No loops yet')).toBeInTheDocument();
    expect(screen.getByLabelText('Loop prompt')).toBeInTheDocument();
  });
});

it('prefills a loop editor and applies a saved edit without waiting for a refetch', async () => {
  const user = userEvent.setup();
  const loop = {
    id: 'loop-edit', name: 'Watch release', prompt: 'Original prompt', intervalMs: 75_000,
    cwd: '/old', providerId: 'provider-1', timeout: 600_000, isRunning: true, currentIteration: 3,
  };
  getLoops.mockResolvedValueOnce([loop]);
  getLoopProviders.mockResolvedValueOnce({ providers: [{ id: 'provider-1', name: 'Example provider', type: 'cli' }] });
  const patch = {
    name: 'Watch deployment', prompt: '  Updated prompt\n', interval: '5m', cwd: '/new', providerId: null, timeout: 750_000,
  };
  updateLoop.mockResolvedValueOnce({ ...loop, ...patch, intervalMs: 300_000 });
  render(<Loops />);
  await user.click(await screen.findByRole('button', { name: 'Edit' }));

  const editor = within(screen.getByRole('form', { name: 'Edit Loop' }));
  const name = editor.getByLabelText('Name (optional)');
  const prompt = editor.getByLabelText('Loop prompt');
  const directory = editor.getByLabelText('Working Directory (optional)');
  const provider = editor.getByLabelText('AI Provider');
  const timeout = editor.getByLabelText('Timeout (minutes)');
  expect(name).toHaveValue('Watch release');
  expect(prompt).toHaveValue('Original prompt');
  expect(directory).toHaveValue('/old');
  expect(provider).toHaveValue('provider-1');
  expect(timeout).toHaveValue(10);
  expect(editor.getByLabelText('Interval')).toHaveValue('75s');
  await user.clear(name);
  await user.type(name, patch.name);
  await user.clear(prompt);
  await user.paste(patch.prompt);
  await user.click(editor.getByRole('button', { name: '5m' }));
  await user.clear(directory);
  await user.type(directory, patch.cwd);
  await user.selectOptions(provider, '');
  await user.clear(timeout);
  await user.type(timeout, '12.5');
  await user.click(editor.getByRole('button', { name: 'Save' }));

  expect(updateLoop).toHaveBeenCalledExactlyOnceWith(loop.id, patch);
  expect(await screen.findByRole('button', { name: patch.name })).toBeInTheDocument();
  expect(screen.queryByRole('form', { name: 'Edit Loop' })).not.toBeInTheDocument();
  expect(screen.getByText('#3 iterations')).toBeInTheDocument();
  expect(screen.getByText('Active')).toBeInTheDocument();
});

it('keeps a legacy timeout when saving a different field and drops cancelled edits', async () => {
  const user = userEvent.setup();
  const loop = {
    id: 'loop-existing', name: 'Watch release', prompt: 'Original prompt', intervalMs: 60_000, timeout: 7_200_000,
  };
  getLoops.mockResolvedValueOnce([loop]);
  updateLoop.mockClear();
  updateLoop.mockResolvedValueOnce({ ...loop, name: 'Renamed loop' });
  render(<Loops />);
  const editButton = await screen.findByRole('button', { name: 'Edit' });
  await user.click(editButton);
  const form = () => within(screen.getByRole('form', { name: 'Edit Loop' }));
  await user.clear(form().getByLabelText('Name (optional)'));
  await user.click(form().getByRole('button', { name: 'Cancel' }));
  expect(updateLoop).not.toHaveBeenCalled();

  await user.click(editButton);
  const name = form().getByLabelText('Name (optional)');
  expect(name).toHaveValue('Watch release');
  expect(form().getByLabelText('Timeout (minutes)')).toHaveValue(120);
  await user.clear(name);
  await user.type(name, 'Renamed loop');
  await user.click(form().getByRole('button', { name: 'Save' }));
  expect(updateLoop).toHaveBeenCalledExactlyOnceWith(loop.id, { name: 'Renamed loop' });
  expect(await screen.findByRole('button', { name: 'Renamed loop' })).toBeInTheDocument();
});

it('submits a timeout longer than five minutes when creating a loop', async () => {
  const user = userEvent.setup();
  render(<Loops />);
  await user.type(await screen.findByLabelText('Loop prompt'), 'Watch deployment');
  await user.click(screen.getByRole('button', { name: 'Advanced' }));
  const timeout = screen.getByLabelText('Timeout (minutes)');
  await user.type(timeout, '10');
  await user.click(screen.getByRole('button', { name: 'Start Loop' }));
  expect(createLoop.mock.lastCall?.[0].timeout).toBe(600_000);
});

it('keeps long loop names visible and formats whole-unit intervals without a zero unit', async () => {
  const name = 'A loop name that is longer than twenty characters';
  getLoops.mockResolvedValueOnce([
    { id: 'loop-long', name, intervalMs: 7_200_000, isRunning: false },
    { id: 'loop-short', name: 'Short interval', intervalMs: 600_000, isRunning: true },
  ]);
  render(<Loops />);

  const heading = await screen.findByRole('button', { name: new RegExp(name) });
  expect(heading).toHaveAttribute('aria-expanded', 'false');
  expect(screen.getByText(name)).toHaveAttribute('title', name);
  expect(screen.getByText('every 2h')).toBeInTheDocument();
  expect(screen.getByText('every 10m')).toBeInTheDocument();
});

it('prefills an exact whole-unit custom interval and preserves it on an unchanged save', async () => {
  const user = userEvent.setup();
  const loop = {
    id: 'loop-two-hours', name: 'Two hour loop', prompt: 'Watch deployment', intervalMs: 7_200_000,
  };
  getLoops.mockResolvedValueOnce([loop]);
  updateLoop.mockClear();
  render(<Loops />);
  await user.click(await screen.findByRole('button', { name: 'Edit' }));

  const editor = within(screen.getByRole('form', { name: 'Edit Loop' }));
  expect(editor.getByLabelText('Interval')).toHaveValue('2h');
  expect(editor.getByText('e.g. 45s, 15m, 2h, 1d')).toBeInTheDocument();
  await user.click(editor.getByRole('button', { name: 'Save' }));
  expect(updateLoop).not.toHaveBeenCalled();
});
