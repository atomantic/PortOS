import { beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
const api = vi.hoisted(() => ({ getProviders: vi.fn(), updateCosConfig: vi.fn() }));
vi.mock('../../services/apiProviders.js', () => ({ getProviders: api.getProviders }));
vi.mock('../../services/apiAgents.js', () => ({ updateCosConfig: api.updateCosConfig }));
import PersistentMindSandboxControls from './PersistentMindSandboxControls.jsx';
beforeEach(() => {
  vi.clearAllMocks();
  api.getProviders.mockResolvedValue({ providers: [
    { id: 'free-api', name: 'Free API', type: 'api', models: ['openrouter/free'] },
    { id: 'trusted-api', name: 'Trusted API', type: 'api', models: ['example-evaluator'] },
    { id: 'coding-cli', name: 'Coding CLI', type: 'cli', models: ['example-cli'] },
  ] });
});

it('offers only APIs and saves a separate worker/evaluator policy without changing task grants', async () => {
  const user = userEvent.setup();
  const saved = vi.fn();
  api.updateCosConfig.mockResolvedValue({ persistentMindCapabilities: { delegateSandbox: true, createTasks: false } });
  render(<PersistentMindSandboxControls capabilities={{ createTasks: false }} onSaved={saved} />);
  await waitFor(() => expect(screen.getByLabelText('Evaluator provider')).toHaveTextContent('Trusted API'));
  expect(screen.getByLabelText('Evaluator provider')).not.toHaveTextContent('Coding CLI');
  await user.click(screen.getByLabelText('Allow tool-free delegation'));
  expect(screen.getByRole('button', { name: 'Save delegation access' })).toBeDisabled();
  await user.selectOptions(screen.getByLabelText('Evaluator provider'), 'trusted-api');
  await user.click(screen.getByRole('button', { name: 'Add worker' }));
  await user.selectOptions(screen.getByLabelText('Worker 1 provider'), 'free-api');
  await user.click(screen.getByRole('button', { name: 'Save delegation access' }));
  expect(api.updateCosConfig).toHaveBeenCalledWith({ persistentMindCapabilities: {
    delegateSandbox: true, sandboxDelegation: { workers: [{ providerId: 'free-api', model: 'openrouter/free' }], evaluator: { providerId: 'trusted-api', model: 'example-evaluator' } },
  } }, { silent: true });
  expect(saved).toHaveBeenCalledWith({ delegateSandbox: true, createTasks: false });
});

it('prevents self evaluation and preserves failed saves as editable drafts', async () => {
  const user = userEvent.setup();
  const saved = vi.fn();
  api.updateCosConfig.mockRejectedValue(new Error('Save unavailable'));
  render(<PersistentMindSandboxControls capabilities={{ delegateSandbox: true, sandboxDelegation: {
    workers: [{ providerId: 'free-api', model: 'openrouter/free' }], evaluator: { providerId: 'free-api', model: 'openrouter/free' },
  } }} onSaved={saved} />);
  await waitFor(() => expect(screen.getByLabelText('Evaluator provider')).toHaveTextContent('Trusted API'));
  expect(screen.getByRole('button', { name: 'Save delegation access' })).toBeDisabled();
  await user.selectOptions(screen.getByLabelText('Evaluator provider'), 'trusted-api');
  await user.click(screen.getByRole('button', { name: 'Save delegation access' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Save unavailable');
  expect(screen.getByLabelText('Evaluator provider')).toHaveValue('trusted-api');
  expect(saved).not.toHaveBeenCalled();
});

it('keeps edits across equivalent and changed refreshes and cancels to the latest settings', async () => {
  const user = userEvent.setup();
  const capabilities = { sandboxDelegation: { workers: [], evaluator: null } };
  const { rerender } = render(<PersistentMindSandboxControls capabilities={capabilities} />);
  await waitFor(() => expect(screen.getByLabelText('Evaluator provider')).toHaveTextContent('Trusted API'));
  await user.selectOptions(screen.getByLabelText('Evaluator provider'), 'trusted-api');
  await user.click(screen.getByLabelText('Allow tool-free delegation'));

  rerender(<PersistentMindSandboxControls capabilities={structuredClone(capabilities)} />);
  expect(screen.getByLabelText('Evaluator provider')).toHaveValue('trusted-api');
  expect(screen.getByLabelText('Allow tool-free delegation')).toBeChecked();

  const refreshed = { sandboxDelegation: { workers: [], evaluator: { model: 'openrouter/free', providerId: 'free-api' } } };
  rerender(<PersistentMindSandboxControls capabilities={refreshed} />);
  expect(screen.getByLabelText('Evaluator provider')).toHaveValue('trusted-api');

  await user.click(screen.getByRole('button', { name: 'Cancel delegation changes' }));
  expect(screen.getByLabelText('Evaluator provider')).toHaveValue('free-api');
  expect(screen.getByLabelText('Allow tool-free delegation')).not.toBeChecked();
});

it('preserves the surviving worker input when removing a sibling', async () => {
  const user = userEvent.setup();
  render(<PersistentMindSandboxControls capabilities={{ sandboxDelegation: {
    workers: [
      { providerId: 'trusted-api', model: 'example-evaluator' },
      { providerId: 'free-api', model: 'openrouter/free' },
    ],
    evaluator: null,
  } }} />);
  await waitFor(() => expect(screen.getByLabelText('Worker 2 provider')).toHaveValue('free-api'));
  const survivingProvider = screen.getByLabelText('Worker 2 provider');
  await user.click(screen.getByRole('button', { name: 'Remove worker 1' }));
  expect(screen.getByLabelText('Worker 1 provider')).toBe(survivingProvider);
  expect(screen.getByLabelText('Worker 1 model')).toHaveValue('openrouter/free');
});

it('locks overlapping saves before rendering the disabled state', async () => {
  let finishSave;
  api.updateCosConfig.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
  const savingChanged = vi.fn();
  render(<PersistentMindSandboxControls onSavingChange={savingChanged} />);
  await waitFor(() => expect(screen.getByLabelText('Evaluator provider')).toHaveTextContent('Trusted API'));

  const save = screen.getByRole('button', { name: 'Save delegation access' });
  act(() => {
    save.click();
    save.click();
  });
  expect(api.updateCosConfig).toHaveBeenCalledTimes(1);
  expect(savingChanged.mock.calls).toEqual([[true]]);
  await act(async () => finishSave({}));
  expect(savingChanged.mock.calls).toEqual([[true], [false]]);
  expect(save).toBeEnabled();
});

it('aborts the provider list subscription on unmount', async () => {
  api.getProviders.mockImplementation(({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const { unmount } = render(<PersistentMindSandboxControls />);
  const [{ signal }] = api.getProviders.mock.lastCall;
  expect(signal.aborted).toBe(false);
  await act(async () => unmount());
  expect(signal.aborted).toBe(true);
});
