import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({ getPersistentMindSignals: vi.fn(), updateCosConfig: vi.fn(), previewMindGrokVideoRule: vi.fn() }));
vi.mock('../../services/apiAgents.js', () => api);
const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: true }));
vi.mock('../../services/socket', () => ({ default: socket }));

const { default: PersistentMindWakeSignalsPanel } = await import('./PersistentMindWakeSignalsPanel.jsx');

const signal = (overrides = {}) => ({
  id: 'x-saved', label: 'Saved X posts', description: 'Posts the owner saved.', link: '/x',
  enabled: true, maxItems: 10, missingCapabilities: [], total: 3, error: '',
  items: [{ id: 'a:1', label: '@example_author · like', detail: 'video', done: [], since: '2026-01-01T00:00:00Z', link: '/x/a/saved' }],
  ...overrides,
});
const response = (overrides) => ({
  signals: [signal(overrides)],
  inputs: [{ id: 'tasks', label: 'Task catalog and active tasks', on: false, control: 'Tools (Create tasks)' }],
  limits: { minItems: 1, maxItems: 30, defaultItems: 10 },
});
const renderPanel = () => render(<MemoryRouter><PersistentMindWakeSignalsPanel /></MemoryRouter>);

describe('PersistentMindWakeSignalsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getPersistentMindSignals.mockResolvedValue(response());
    api.updateCosConfig.mockResolvedValue({});
  });

  it('shows the live queue with its oldest items and the inputs every wake carries', async () => {
    renderPanel();
    expect(await screen.findByText('@example_author · like')).toBeInTheDocument();
    expect(screen.getByText('3 waiting')).toBeInTheDocument();
    expect(screen.getByText('+2 more wait for later wakes')).toBeInTheDocument();
    expect(screen.getByText(/3 items reach the Mind on its next wake/)).toBeInTheDocument();
    expect(screen.getByText('Task catalog and active tasks')).toBeInTheDocument();
  });

  it('names the missing grant beside a queue the Mind cannot act on', async () => {
    api.getPersistentMindSignals.mockResolvedValue(response({ missingCapabilities: ['createTasks'] }));
    renderPanel();
    expect(await screen.findByRole('link', { name: 'Create tasks' })).toHaveAttribute('href', '/cos/mind?panel=tools');
  });

  it('opts in to sending usage observations without changing queued signals', async () => {
    const user = userEvent.setup();
    api.getPersistentMindSignals.mockResolvedValueOnce(response())
      .mockResolvedValue({ ...response(), includeProviderUsage: true });
    renderPanel();
    const toggle = await screen.findByRole('switch', { name: 'Include provider usage on wake' });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    expect(api.updateCosConfig).toHaveBeenCalledWith({
      persistentMindWakeSignals: { includeProviderUsage: true },
    }, { silent: true });
    await waitFor(() => expect(toggle).toBeChecked());
  });

  it('opts in to one paid render kind without enabling another kind or Grok', async () => {
    const user = userEvent.setup();
    api.getPersistentMindSignals.mockResolvedValue({
      ...response(),
      mediaPolicy: { standalone: false, image: { local: 'allow' }, video: { local: 'allow' } },
      mediaBackends: [
        { kind: 'image', backend: 'fal', label: 'fal.ai', metered: true, available: true },
        { kind: 'video', backend: 'fal', label: 'fal.ai', metered: true, available: true },
        { kind: 'video', backend: 'grok', label: 'Grok', metered: false, available: false, defaultRule: 'review' },
        { kind: 'video', backend: 'runway', label: 'Runway', metered: true, available: false, defaultRule: 'suggest' },
      ],
    });
    renderPanel();
    const input = await screen.findByRole('combobox', { name: 'fal.ai video rule' });
    expect(input).toHaveValue('suggest');
    const grok = screen.getByRole('combobox', { name: 'Grok video rule' });
    expect(grok).toHaveValue('review');
    expect(grok.querySelector('option[value="allow"]')).toBeNull();
    await user.selectOptions(input, 'allow');
    expect(api.updateCosConfig).toHaveBeenCalledWith({
      persistentMindWakeSignals: { mediaPolicy: { video: { fal: 'allow' } } },
    }, { silent: true });
    expect(screen.getByRole('combobox', { name: 'fal.ai image rule' })).toHaveValue('suggest');
    const runway = screen.getByRole('combobox', { name: 'Runway video rule' });
    expect(runway).toHaveValue('suggest');
    await user.selectOptions(runway, 'review');
    expect(api.updateCosConfig).toHaveBeenLastCalledWith({
      persistentMindWakeSignals: { mediaPolicy: { video: { runway: 'review' } } },
    }, { silent: true });
  });

  it('checks a saved Grok rule without granting or scheduling a render', async () => {
    const user = userEvent.setup();
    const rule = { normalAbove: 50, nearResetAtLeast: 5, withinHours: 24 };
    api.getPersistentMindSignals.mockResolvedValue({ ...response(), grokVideoRule: rule });
    api.previewMindGrokVideoRule.mockResolvedValue({
      decision: 'matches', remaining: 5, resetsAt: '2026-12-11T06:00:00Z',
    });
    renderPanel();
    expect(await screen.findByLabelText('More than (%)')).toHaveValue(50);
    await user.click(screen.getByRole('button', { name: 'Check saved rule' }));
    expect(await screen.findByText(/Matches the rule: 5% remaining/)).toBeInTheDocument();
    expect(api.previewMindGrokVideoRule).toHaveBeenCalledOnce();
    expect(api.updateCosConfig).not.toHaveBeenCalled();
  });

  it('saves a signal switch through the CoS config and reloads', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole('checkbox', { name: 'Send on wake' }));
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith({ persistentMindWakeSignals: { signals: { 'x-saved': { enabled: false } } } }, { silent: true }));
    await waitFor(() => expect(api.getPersistentMindSignals).toHaveBeenCalledTimes(2));
  });
});
