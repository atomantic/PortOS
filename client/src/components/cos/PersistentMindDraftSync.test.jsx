// One server-change-vs-draft case per Persistent Mind config editor (#24197): a value that
// changes under a dirty or in-flight draft never replaces the edit, and one that arrives
// while the editor is clean is adopted.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({ updateCosConfig: vi.fn(), getProviders: vi.fn() }));
vi.mock('../../services/apiAgents.js', () => ({ updateCosConfig: api.updateCosConfig }));
vi.mock('../../services/apiProviders.js', () => ({ getProviders: api.getProviders }));
vi.mock('../../services/apiLocalLlm', () => ({
  getLocalLlmStatus: vi.fn().mockResolvedValue({}),
  getToolUseModels: vi.fn().mockResolvedValue({ models: [] }),
  getVisionModels: vi.fn().mockResolvedValue({ models: [] }),
}));
vi.mock('../../hooks/useProviderModels', () => ({
  default: () => ({
    providers: [{ id: 'ollama', name: 'Ollama', type: 'api', defaultModel: 'a', models: ['a', 'b'] }],
    availableModels: ['a', 'b'],
    retry: vi.fn(),
    setSelectedProviderId: vi.fn(),
    setSelectedModel: vi.fn(),
  }),
}));
vi.mock('../ui/Toast');

import PersistentMindTaskAccessControls from './PersistentMindTaskAccessControls.jsx';
import PersistentMindToolExposureControls from './PersistentMindToolExposureControls.jsx';
import PersistentMindSandboxControls from './PersistentMindSandboxControls.jsx';
import PersistentMindTaskModelAllowlistControls from './PersistentMindTaskModelAllowlistControls.jsx';
import PersistentMindProfileControls from './PersistentMindProfileControls.jsx';

const pendingSave = () => {
  let settle;
  api.updateCosConfig.mockImplementation(() => new Promise((resolve) => { settle = resolve; }));
  return (value = {}) => act(async () => { settle(value); });
};

beforeEach(() => {
  vi.clearAllMocks();
  api.getProviders.mockResolvedValue({ providers: [
    { id: 'ollama', name: 'Ollama', type: 'cli', enabled: true, models: ['a', 'b'] },
    { id: 'free-api', name: 'Free API', type: 'api', models: ['m1'] },
    { id: 'trusted-api', name: 'Trusted API', type: 'api', models: ['m2'] },
  ] });
});

describe('task access editor', () => {
  const ui = (capabilities) => <MemoryRouter><PersistentMindTaskAccessControls capabilities={capabilities} /></MemoryRouter>;

  it('adopts a server change while clean', async () => {
    const { rerender } = render(ui({ createTasks: false }));
    rerender(ui({ createTasks: false, fileIssues: true }));
    await waitFor(() => expect(screen.getByLabelText(/read and file GitHub\/GitLab issues/)).toBeChecked());
  });

  it('keeps the optimistic edit while its save is in flight', async () => {
    const settle = pendingSave();
    const { rerender } = render(ui({ createTasks: false }));
    fireEvent.click(screen.getByLabelText(/queue Agent Ops agent tasks/));
    rerender(ui({ createTasks: false, fileIssues: true }));
    expect(screen.getByLabelText(/queue Agent Ops agent tasks/)).toBeChecked();
    expect(screen.getByLabelText(/read and file GitHub\/GitLab issues/)).not.toBeChecked();
    await settle({ persistentMindCapabilities: { createTasks: true, fileIssues: true } });
  });
});

describe('tool exposure editor', () => {
  const ui = (retention) => <PersistentMindToolExposureControls capabilities={{ toolExposureRetentionTurns: retention }} />;

  it('adopts a server change while clean', () => {
    const { rerender } = render(ui(3));
    rerender(ui(9));
    expect(screen.getByLabelText(/Retention window/)).toHaveValue(9);
  });

  it('keeps a typed edit and surfaces the server change', async () => {
    const { rerender } = render(ui(3));
    fireEvent.change(screen.getByLabelText(/Retention window/), { target: { value: '7' } });
    rerender(ui(9));
    expect(screen.getByLabelText(/Retention window/)).toHaveValue(7);
    expect(screen.getByRole('status')).toHaveTextContent('changed elsewhere');
    await userEvent.click(screen.getByRole('button', { name: /Discard my edits/ }));
    expect(screen.getByLabelText(/Retention window/)).toHaveValue(9);
  });
});

describe('sandbox delegation editor', () => {
  const ui = (capabilities) => <PersistentMindSandboxControls capabilities={capabilities} />;

  it('adopts a server change while clean', async () => {
    const { rerender } = render(ui({}));
    await act(async () => {});
    rerender(ui({ delegateSandbox: true, sandboxDelegation: { workers: [], evaluator: null } }));
    expect(screen.getByLabelText('Allow tool-free delegation')).toBeChecked();
  });

  it('keeps an edit and surfaces the server change', async () => {
    const { rerender } = render(ui({}));
    await userEvent.click(screen.getByRole('button', { name: 'Add worker' }));
    rerender(ui({ delegateSandbox: true, sandboxDelegation: { workers: [], evaluator: null } }));
    expect(screen.getByLabelText('Worker 1 provider')).toBeInTheDocument();
    expect(screen.getByLabelText('Allow tool-free delegation')).not.toBeChecked();
    expect(screen.getByRole('status')).toHaveTextContent('changed elsewhere');
    await userEvent.click(screen.getByRole('button', { name: /Discard my edits/ }));
    expect(screen.getByLabelText('Allow tool-free delegation')).toBeChecked();
    expect(screen.queryByLabelText('Worker 1 provider')).toBeNull();
  });
});

describe('task model allowlist editor', () => {
  const ui = (taskModelAllowlist) => <PersistentMindTaskModelAllowlistControls capabilities={{ createTasks: true, taskModelAllowlist }} />;

  it('adopts a server change while clean', async () => {
    const { rerender } = render(ui([]));
    rerender(ui([{ providerId: 'ollama', model: 'b' }]));
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue('b'));
  });

  it('keeps the optimistic entry while its save is in flight', async () => {
    const settle = pendingSave();
    const { rerender } = render(ui([]));
    await userEvent.click(await screen.findByRole('button', { name: 'Add model' }));
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue('a'));
    rerender(ui([{ providerId: 'ollama', model: 'b' }]));
    expect(screen.getByLabelText('Model')).toHaveValue('a');
    await settle();
  });
});

describe('profile editor', () => {
  const profile = (overrides) => ({ enabled: false, providerId: 'ollama', model: 'a', wakeIntervalMinutes: 30, ...overrides });
  const ui = (value) => <PersistentMindProfileControls profile={value} />;

  it('adopts a server change while clean', async () => {
    const { rerender } = render(ui(profile()));
    await act(async () => {});
    rerender(ui(profile({ enabled: true, wakeIntervalMinutes: 60 })));
    expect(screen.getByLabelText('Enable persistent mind profile')).toBeChecked();
    expect(screen.getByLabelText('Wake cadence')).toHaveValue('60');
  });

  it('keeps the optimistic edit while its save is in flight', async () => {
    const settle = pendingSave();
    const { rerender } = render(ui(profile()));
    fireEvent.click(screen.getByLabelText('Enable persistent mind profile'));
    rerender(ui(profile({ wakeIntervalMinutes: 60 })));
    expect(screen.getByLabelText('Enable persistent mind profile')).toBeChecked();
    expect(screen.getByLabelText('Wake cadence')).toHaveValue('30');
    await settle();
  });
});
