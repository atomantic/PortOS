import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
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

  it('allows opting any provider into unattended rendering per kind without enabling other kinds', async () => {
    const user = userEvent.setup();
    api.getPersistentMindSignals.mockResolvedValue({
      ...response(),
      mediaPolicy: { standalone: false, image: { local: 'allow' }, video: { local: 'allow' } },
      mediaBackends: [
        { kind: 'image', backend: 'fal', label: 'fal.ai', metered: true, available: true },
        { kind: 'video', backend: 'fal', label: 'fal.ai', metered: true, available: true },
        { kind: 'video', backend: 'grok', label: 'Grok', metered: false, available: true, defaultRule: 'review' },
        { kind: 'video', backend: 'runway', label: 'Runway', metered: true, available: true, defaultRule: 'suggest' },
      ],
    });
    renderPanel();
    const input = await screen.findByRole('combobox', { name: 'fal.ai video rule' });
    expect(input).toHaveValue('suggest');
    const grok = screen.getByRole('combobox', { name: 'Grok video rule' });
    expect(grok).toHaveValue('review');
    expect(grok.querySelector('option[value="allow"]')).toHaveTextContent('Allow unattended');
    await user.selectOptions(input, 'allow');
    expect(api.updateCosConfig).toHaveBeenCalledWith({
      persistentMindWakeSignals: { mediaPolicy: { video: { fal: 'allow' } } },
    }, { silent: true });
    expect(screen.getByRole('combobox', { name: 'fal.ai image rule' })).toHaveValue('suggest');
    await user.selectOptions(grok, 'allow');
    expect(api.updateCosConfig).toHaveBeenLastCalledWith({
      persistentMindWakeSignals: { mediaPolicy: { video: { grok: 'allow' } } },
    }, { silent: true });
    const runway = screen.getByRole('combobox', { name: 'Runway video rule' });
    expect(runway).toHaveValue('suggest');
    expect(runway.querySelector('option[value="allow"]')).toHaveTextContent('Allow unattended (paid)');
    await user.selectOptions(runway, 'allow');
    expect(api.updateCosConfig).toHaveBeenLastCalledWith({
      persistentMindWakeSignals: { mediaPolicy: { video: { runway: 'allow' } } },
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

  describe('creative play', () => {
    const play = (overrides) => ({
      id: 'creative-play', label: 'Creative play', description: 'On a quiet wake, the Mind may make one sketch.', link: '/creative-commission',
      enabled: true, timesPerDay: 2, missingCapabilities: [], total: 0, items: [], error: '', ...overrides,
    });
    const showPlay = async (overrides) => {
      api.getPersistentMindSignals.mockResolvedValue({ ...response(), signals: [signal(), play(overrides)] });
      renderPanel();
      return within(await screen.findByRole('region', { name: 'Creative play' }));
    };

    it('turns on, takes a number of times per day, and is not counted as something waiting', async () => {
      const user = userEvent.setup();
      const card = await showPlay({ enabled: false });
      const count = card.getByRole('combobox', { name: 'Times per day' });
      expect(count).toBeDisabled();
      const toggle = card.getByRole('switch', { name: 'Creative play' });
      expect(toggle).not.toBeChecked();
      api.getPersistentMindSignals.mockResolvedValue({ ...response(), signals: [signal(), play({ total: 1, usedToday: 0, hold: null })] });
      await user.click(toggle);
      expect(api.updateCosConfig).toHaveBeenLastCalledWith({ persistentMindWakeSignals: { signals: { 'creative-play': { enabled: true } } } }, { silent: true });
      expect(await card.findByText('Ready for the next quiet wake.')).toBeInTheDocument();
      expect(screen.getByText(/3 items reach the Mind on its next wake/)).toBeInTheDocument();
      await user.selectOptions(count, '6');
      expect(api.updateCosConfig).toHaveBeenLastCalledWith({ persistentMindWakeSignals: { signals: { 'creative-play': { timesPerDay: 6 } } } }, { silent: true });
    });

    it.each([
      [{ usedToday: 2, hold: 'day-used' }, 'Used 2 of 2 today. That is all for today.'],
      [{ usedToday: 1, hold: 'awaiting-reaction' }, 'Used 1 of 2 today. Paused while three ideas from the Mind have no like, dislike or note.'],
      [{ usedToday: 0, hold: 'gpu-busy' }, 'The GPU is busy right now.'],
      [{ usedToday: 1, hold: null, total: 1 }, 'Used 1 of 2 today.'],
      [{ hold: 'work-waiting' }, 'Other work waits, so the next wake does that first.'],
      [{ total: null, error: 'Unavailable right now' }, 'Unavailable right now'],
    ])('says what %o means', async (state, text) => {
      expect((await showPlay(state)).getByText(text)).toBeInTheDocument();
    });

    it('names the grant it needs', async () => {
      const card = await showPlay({ missingCapabilities: ['createTasks'] });
      expect(card.getByRole('link', { name: 'Create tasks' })).toHaveAttribute('href', '/cos/mind?panel=tools');
      expect(card.queryByText('Ready for the next quiet wake.')).toBeNull();
    });
  });

  it('saves a signal switch through the CoS config and reloads', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole('checkbox', { name: 'Send on wake' }));
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith({ persistentMindWakeSignals: { signals: { 'x-saved': { enabled: false } } } }, { silent: true }));
    await waitFor(() => expect(api.getPersistentMindSignals).toHaveBeenCalledTimes(2));
  });
});
