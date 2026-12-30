import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  createFeatureAgent: vi.fn(),
  updateFeatureAgent: vi.fn(),
  getToolUseModels: vi.fn(),
}));
const providerHook = vi.hoisted(() => ({
  providers: [{
    id: 'codex',
    name: 'Codex',
    type: 'cli',
    enabled: true,
    defaultModel: 'gpt-5',
    models: ['gpt-5'],
  }],
  activeProviderId: 'codex',
}));

vi.mock('../../services/apiAgents.js', () => ({ createFeatureAgent: api.createFeatureAgent, updateFeatureAgent: api.updateFeatureAgent }));
vi.mock('../../services/apiLocalLlm', () => ({ getToolUseModels: api.getToolUseModels }));
vi.mock('../../hooks/useProviderModels', () => ({ default: () => providerHook }));
vi.mock('../../hooks/useCodeReviewDefaults', () => ({
  useCodeReviewDefaults: () => ({ reviewers: ['codex', 'antigravity'], usernames: [], optionalReviewers: [], reviewerMaxRounds: {}, stopMode: 'all', reviewerApplies: false }),
}));
vi.mock('../../hooks/useReviewerModelOptions', () => ({
  default: () => ({ optionsByReviewer: {}, freeText: {}, unavailable: {}, loaded: true }),
}));
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toastMock }));

import ConfigTab from './ConfigTab.jsx';

beforeEach(() => {
  vi.clearAllMocks();
  api.getToolUseModels.mockResolvedValue({ models: [] });
  api.createFeatureAgent.mockResolvedValue({ id: 'fa-example' });
});

describe('Feature agent code review controls', () => {
  it('saves the PR policy and reviewer choice with the shared Code Review controls, and resets to defaults', async () => {
    const agent = {
      id: 'saved-agent', name: 'Saved', description: 'Maintain the app', appId: 'app-example',
      schedule: { mode: 'cron', cronExpression: '0 9 * * *' }, review: { reviewers: ['codex'] },
    };
    const apps = [{ id: 'app-example', name: 'Example App' }];
    api.updateFeatureAgent.mockImplementation(async (_id, config) => ({ ...agent, ...config }));
    const onSave = saved => rerender(<ConfigTab agent={saved} apps={apps} onSave={onSave} />);
    const { rerender } = render(<ConfigTab agent={agent} apps={apps} onSave={onSave} />);
    await act(async () => {});

    fireEvent.change(screen.getByLabelText('After opening PR'), { target: { value: 'review-then-merge' } });
    fireEvent.click(screen.getByText('Use system Code Review Defaults'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save Config' })); });
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenLastCalledWith('saved-agent', expect.objectContaining({
      review: { prCompletion: 'review-then-merge' },
    })));

    fireEvent.change(screen.getByLabelText('After opening PR'), { target: { value: 'merge-on-green' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save Config' })); });
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenLastCalledWith('saved-agent', expect.objectContaining({
      review: { prCompletion: 'merge-on-green' },
    })));
    expect(screen.queryByLabelText('Remove Antigravity')).not.toBeInTheDocument();
  });
});

describe('Feature agent creation', () => {
  it.each([true, false])('opens the new agent only while the form is still open (open: %s)', async (open) => {
    let resolveCreate;
    api.createFeatureAgent.mockReturnValue(new Promise(resolve => { resolveCreate = resolve; }));
    const onSave = vi.fn();
    const { unmount } = render(<ConfigTab isCreate apps={[{ id: 'app-example', name: 'Example App' }]} onSave={onSave} />);
    await act(async () => {});
    fireEvent.submit(screen.getByLabelText('Name').closest('form'));
    await waitFor(() => expect(api.createFeatureAgent).toHaveBeenCalledOnce());

    if (!open) unmount();
    await act(async () => { resolveCreate({ id: 'fa-example' }); });

    expect(toastMock.success).toHaveBeenCalledWith('Feature agent created');
    expect(onSave).toHaveBeenCalledTimes(open ? 1 : 0);
  });
});

describe('Feature agent AI provider controls', () => {
  it('offers scheduled and standby run modes and preserves legacy scheduled values on save', async () => {
    api.updateFeatureAgent.mockResolvedValue({ id: 'saved-agent' });
    render(<ConfigTab agent={{
      id: 'saved-agent', name: 'Saved', description: 'Maintain the app', appId: 'app-example',
      autonomyLevel: 'yolo', schedule: { mode: 'interval', intervalMs: 86400000 },
      goals: ['Existing goal with\nmultiple lines'],
    }} apps={[{ id: 'app-example', name: 'Example App' }]} />);

    const runMode = screen.getByLabelText('Run mode');
    expect(runMode).toHaveValue('scheduled');
    expect([...runMode.options].map(option => option.textContent)).toEqual([
      'Scheduled - Runs on its schedule', 'Standby - Only when triggered',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Save Config' }));
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenCalledWith('saved-agent', expect.objectContaining({
      autonomyLevel: 'yolo',
      goals: ['Existing goal with\nmultiple lines'],
    })));
  });

  it('uses the shared provider/model/effort selectors and persists their choices', async () => {
    render(<ConfigTab isCreate apps={[{ id: 'app-example', name: 'Example App' }]} />);

    expect(screen.queryByLabelText('Provider ID')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Model')).toBeInTheDocument();
    expect(screen.getByLabelText('Provider')).toHaveValue('');

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'codex' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gpt-5' } });
    fireEvent.change(screen.getByLabelText('Thinking effort'), { target: { value: 'high' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Example Agent' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Improve the example app' } });
    fireEvent.change(screen.getByLabelText('App'), { target: { value: 'app-example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create & start agent' }));

    await waitFor(() => expect(api.createFeatureAgent).toHaveBeenCalledWith(expect.objectContaining({
      startOnCreate: true,
      providerId: 'codex',
      model: 'gpt-5',
      effort: 'high',
    })));
  });

  it('shows saved execution options, keeps a new choice, and clears it on provider switch', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({
      options: [{ key: 'serviceTier', label: 'Speed', values: ['standard', 'fast'] }],
    }) }));
    const agent = {
      id: 'saved-agent', name: 'Saved', description: 'Maintain the app', appId: 'app-example',
      providerId: 'codex', model: 'gpt-5', executionOptions: { serviceTier: 'fast' },
    };
    api.updateFeatureAgent.mockImplementation(async (_id, config) => ({ ...agent, ...config }));
    render(<ConfigTab agent={agent} apps={[{ id: 'app-example', name: 'Example App' }]} />);
    const save = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save Config' })); });
    await screen.findByRole('option', { name: 'Standard' });
    expect(screen.getByLabelText('Speed')).toHaveValue('fast');

    fireEvent.change(screen.getByLabelText('Speed'), { target: { value: 'standard' } });
    expect(screen.getByLabelText('Speed')).toHaveValue('standard');
    await save();
    expect(api.updateFeatureAgent).toHaveBeenLastCalledWith('saved-agent', expect.objectContaining({
      executionOptions: { serviceTier: 'standard' },
    }));

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: '' } });
    await save();
    expect(api.updateFeatureAgent).toHaveBeenLastCalledWith('saved-agent', expect.objectContaining({
      executionOptions: {},
    }));
    vi.unstubAllGlobals();
  });

  it('sends one create request for rapid repeated submissions', async () => {
    const created = { id: 'fa-example' };
    let finishCreate;
    api.createFeatureAgent.mockReturnValueOnce(new Promise(resolve => { finishCreate = resolve; }));
    const onSave = vi.fn();
    render(<ConfigTab isCreate apps={[{ id: 'app-example', name: 'Example App' }]} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Example Agent' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Improve the example app' } });
    fireEvent.change(screen.getByLabelText('App'), { target: { value: 'app-example' } });
    const form = screen.getByRole('button', { name: 'Create & start agent' }).form;

    // Two submit events can arrive before React commits the disabled button.
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });

    expect(api.createFeatureAgent).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Saving...' })).toBeDisabled();
    await act(async () => { finishCreate(created); });
    expect(onSave).toHaveBeenCalledExactlyOnceWith(created);
  });

  it.each(['draft', 'standby'])('does not request activation for %s', async mode => {
    render(<ConfigTab isCreate apps={[{ id: 'app-example', name: 'Example App' }]} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Example Agent' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Improve the example app' } });
    fireEvent.change(screen.getByLabelText('App'), { target: { value: 'app-example' } });
    if (mode === 'standby') {
      fireEvent.change(screen.getByLabelText('Run mode'), { target: { value: 'standby' } });
    } else {
      fireEvent.click(screen.getByRole('checkbox', { name: /start after creating/i }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }));
    await waitFor(() => expect(api.createFeatureAgent).toHaveBeenCalledWith(
      expect.objectContaining({ startOnCreate: false })
    ));
  });
});

describe('Feature agent save failures', () => {
  it('shows the server error through the shared request wrapper and keeps the form', async () => {
    const real = await vi.importActual('../../services/apiAgents');
    api.createFeatureAgent.mockImplementation(real.createFeatureAgent);
    toastMock.error.mockClear();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({ error: 'Agent store unavailable' }) }));
    render(<ConfigTab isCreate apps={[{ id: 'app-example', name: 'Example App' }]} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Example Agent' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Improve the example app' } });
    fireEvent.change(screen.getByLabelText('App'), { target: { value: 'app-example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create & start agent' }));

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Agent store unavailable'));
    expect(screen.getByLabelText('Name')).toHaveValue('Example Agent');
    vi.unstubAllGlobals();
  });
});


describe('Feature agent calendar schedule', () => {
  it('uses the shared day and time controls on new agents', async () => {
    render(<ConfigTab isCreate apps={[{ id: 'app-example', name: 'Example App' }]} />);
    expect(screen.queryByLabelText('Interval (minutes)')).not.toBeInTheDocument();
    expect(screen.getByText(/first run waits for the next scheduled time/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mon', exact: true }));
    fireEvent.change(screen.getByLabelText('Time of day'), { target: { value: '09:15' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Calendar Agent' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Improve the example app' } });
    fireEvent.change(screen.getByLabelText('App'), { target: { value: 'app-example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create & start agent' }));
    await waitFor(() => expect(api.createFeatureAgent).toHaveBeenCalledWith(expect.objectContaining({
      schedule: { mode: 'cron', cronExpression: '15 9 * * 1' },
    })));
  });

  it('keeps an existing interval unless the user switches to calendar scheduling', async () => {
    api.updateFeatureAgent.mockResolvedValue({ id: 'saved-agent' });
    render(<ConfigTab agent={{
      id: 'saved-agent', name: 'Saved', description: 'Maintain the app', appId: 'app-example',
      schedule: { mode: 'interval', intervalMs: 86400000 },
    }} apps={[{ id: 'app-example', name: 'Example App' }]} />);
    await act(async () => {});
    expect(screen.getByLabelText('Interval (minutes)')).toHaveValue(1440);
    fireEvent.click(screen.getByRole('button', { name: 'Save Config' }));
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenCalledWith('saved-agent', expect.objectContaining({
      schedule: { mode: 'interval', intervalMs: 86400000 },
    })));
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'cron' } });
    expect(screen.getByLabelText('Time of day')).toHaveValue('07:00');
  });

  it('replaces a cleared interval with the retyped minutes', async () => {
    api.updateFeatureAgent.mockResolvedValue({ id: 'saved-agent' });
    render(<ConfigTab agent={{
      id: 'saved-agent', name: 'Saved', description: 'Maintain the app', appId: 'app-example',
      schedule: { mode: 'interval', intervalMs: 3600000 },
    }} apps={[{ id: 'app-example', name: 'Example App' }]} />);
    await act(async () => {});
    const interval = screen.getByLabelText('Interval (minutes)');
    fireEvent.change(interval, { target: { value: '' } });
    expect(interval).toHaveValue(null);
    fireEvent.change(interval, { target: { value: '3' } });
    fireEvent.change(interval, { target: { value: '30' } });
    fireEvent.blur(interval);
    expect(interval).toHaveValue(30);
    fireEvent.click(screen.getByRole('button', { name: 'Save Config' }));
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenCalledWith('saved-agent', expect.objectContaining({
      schedule: { mode: 'interval', intervalMs: 1800000 },
    })));
  });

  it('creates a new continuous agent with 0 minutes delay or a custom minute delay', async () => {
    render(<ConfigTab isCreate apps={[{ id: 'app-example', name: 'Example App' }]} />);
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'continuous' } });
    const delay = screen.getByLabelText('Delay after completion (minutes)');
    expect(delay).toHaveValue(0);
    expect(screen.getByText(/Starts the next run as soon as the current run finishes/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Loop Agent' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Continuously improve the app' } });
    fireEvent.change(screen.getByLabelText('App'), { target: { value: 'app-example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create & start agent' }));
    await waitFor(() => expect(api.createFeatureAgent).toHaveBeenCalledWith(expect.objectContaining({
      schedule: { mode: 'continuous', pauseBetweenRunsMs: 0 },
    })));

    fireEvent.change(delay, { target: { value: '15' } });
    fireEvent.blur(delay);
    expect(screen.getByText(/Waits 15 minutes after each run finishes/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create & start agent' }));
    await waitFor(() => expect(api.createFeatureAgent).toHaveBeenLastCalledWith(expect.objectContaining({
      schedule: { mode: 'continuous', pauseBetweenRunsMs: 900000 },
    })));
  });

  it('allows switching a calendar agent to continuous and preserves 0 minutes on reload', async () => {
    api.updateFeatureAgent.mockResolvedValue({ id: 'saved-agent' });
    const { rerender } = render(<ConfigTab agent={{
      id: 'saved-agent', name: 'Saved', description: 'Maintain the app', appId: 'app-example',
      schedule: { mode: 'cron', cronExpression: '*/30 * * * *', pauseBetweenRunsMs: 60000 },
    }} apps={[{ id: 'app-example', name: 'Example App' }]} />);
    await act(async () => {});
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'continuous' } });
    expect(screen.getByLabelText('Delay after completion (minutes)')).toHaveValue(0);
    fireEvent.click(screen.getByRole('button', { name: 'Save Config' }));
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenCalledWith('saved-agent', expect.objectContaining({
      schedule: { mode: 'continuous', pauseBetweenRunsMs: 0 },
    })));

    rerender(<ConfigTab agent={{
      id: 'saved-agent', name: 'Saved', description: 'Maintain the app', appId: 'app-example',
      schedule: { mode: 'continuous', pauseBetweenRunsMs: 0 },
    }} apps={[{ id: 'app-example', name: 'Example App' }]} />);
    expect(screen.getByLabelText('Delay after completion (minutes)')).toHaveValue(0);
  });

  it('shows a legacy sub-minute continuous delay accurately and lets the user replace it with 0 minutes', async () => {
    api.updateFeatureAgent.mockResolvedValue({ id: 'saved-agent' });
    render(<ConfigTab agent={{
      id: 'saved-agent', name: 'Saved', description: 'Maintain the app', appId: 'app-example',
      schedule: { mode: 'continuous', pauseBetweenRunsMs: 20000 },
    }} apps={[{ id: 'app-example', name: 'Example App' }]} />);
    await act(async () => {});
    const delay = screen.getByLabelText('Delay after completion (minutes)');
    expect(delay).toHaveValue(null);
    expect(delay).toHaveAttribute('placeholder', '20s');
    expect(screen.getByText(/Currently waits 20 seconds after each run finishes/i)).toBeInTheDocument();

    fireEvent.change(delay, { target: { value: '0' } });
    fireEvent.blur(delay);
    expect(delay).toHaveValue(0);
    fireEvent.click(screen.getByRole('button', { name: 'Save Config' }));
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenCalledWith('saved-agent', expect.objectContaining({
      schedule: { mode: 'continuous', pauseBetweenRunsMs: 0 },
    })));
  });
});

describe('Feature agent quiet hours', () => {
  const apps = [{ id: 'app-example', name: 'Example App' }];
  const agent = { id: 'saved-agent', name: 'Saved', description: 'Maintain the app', appId: apps[0].id };
  const add = () => fireEvent.click(screen.getByRole('button', { name: 'Add quiet window' }));

  it('creates a calendar agent with the edited window and selected weekdays', async () => {
    render(<ConfigTab isCreate apps={apps} />);
    await act(async () => {});
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: agent.name } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: agent.description } });
    fireEvent.change(screen.getByLabelText('App'), { target: { value: agent.appId } });
    add();
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '21:15' } });
    fireEvent.change(screen.getByLabelText('End'), { target: { value: '06:30' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Sun' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Sat' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create & start agent' }));
    await waitFor(() => expect(api.createFeatureAgent).toHaveBeenCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({ mode: 'cron', quietHours: [
        { start: '21:15', end: '06:30', daysOfWeek: [1, 2, 3, 4, 5] },
      ] }),
    })));
  });

  it('validates the window in a legacy schedule and saves removal of the last window', async () => {
    const schedule = {
      mode: 'interval', intervalMs: 3600000, timezone: 'America/Los_Angeles',
      quietHours: [{ start: '09:00', end: '11:00', daysOfWeek: [1] }],
    };
    api.updateFeatureAgent.mockResolvedValue({ id: agent.id });
    render(<ConfigTab agent={{ ...agent, schedule }} apps={apps} />);
    const save = screen.getByRole('button', { name: 'Save Config' });
    expect(screen.getByText(/Times use America\/Los_Angeles/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('End'), { target: { value: '09:00' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Start and end times must differ.');
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('End'), { target: { value: '12:00' } });
    fireEvent.click(screen.getByLabelText('Mon'));
    expect(screen.getByRole('alert')).toHaveTextContent('Select at least one day.');
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove quiet window 1' }));
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenCalledWith(agent.id, expect.objectContaining({
      schedule: { mode: 'interval', intervalMs: 3600000, quietHours: [] },
    })));
  });

  it('caps additions at ten and omits weekdays for every-day windows', async () => {
    api.updateFeatureAgent.mockResolvedValue({ id: agent.id });
    render(<ConfigTab agent={{ ...agent, schedule: { mode: 'continuous' } }} apps={apps} />);
    for (let count = 0; count < 10; count += 1) add();
    expect(screen.getByRole('button', { name: 'Add quiet window' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save Config' }));
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenCalledWith(agent.id, expect.objectContaining({
      schedule: { mode: 'continuous', quietHours: Array(10).fill({ start: '22:00', end: '07:00' }) },
    })));
  });
});

describe('Feature agent app selection', () => {
  const activeApps = [{ id: 'app-active', name: 'Active App' }];
  const savedAgent = { id: 'saved-agent', name: 'Saved', description: 'Maintain the app', appId: 'app-archived' };
  const appSelect = () => screen.getByLabelText('App');

  it('keeps a saved app that is no longer in the list selected so config edits can save', async () => {
    api.updateFeatureAgent.mockResolvedValue({ id: savedAgent.id });
    render(<ConfigTab agent={savedAgent} apps={activeApps} />);
    expect(appSelect()).toHaveValue('app-archived');
    expect(appSelect().validity.valid).toBe(true);

    fireEvent.change(screen.getByLabelText('Run mode'), { target: { value: 'standby' } });
    expect(screen.getByLabelText('App').closest('form').checkValidity()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save Config' }));
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenCalledWith(savedAgent.id, expect.objectContaining({
      appId: 'app-archived',
      autonomyLevel: 'standby',
    })));
  });

  it('keeps the saved app selectable when apps failed to load (empty list)', async () => {
    api.updateFeatureAgent.mockResolvedValue({ id: savedAgent.id });
    render(<ConfigTab agent={savedAgent} apps={[]} />);
    expect(appSelect()).toHaveValue('app-archived');
    fireEvent.click(screen.getByRole('button', { name: 'Save Config' }));
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenCalledWith(savedAgent.id, expect.objectContaining({
      appId: 'app-archived',
    })));
  });

  it('lets the user switch to an active app and back to the saved app', async () => {
    api.updateFeatureAgent.mockResolvedValue({ id: savedAgent.id });
    render(<ConfigTab agent={savedAgent} apps={activeApps} />);
    fireEvent.change(appSelect(), { target: { value: 'app-active' } });
    fireEvent.change(appSelect(), { target: { value: 'app-archived' } });
    expect(appSelect()).toHaveValue('app-archived');
    fireEvent.click(screen.getByRole('button', { name: 'Save Config' }));
    await waitFor(() => expect(api.updateFeatureAgent).toHaveBeenCalledWith(savedAgent.id, expect.objectContaining({
      appId: 'app-archived',
    })));
  });

  it('still requires choosing an active app when creating', async () => {
    render(<ConfigTab isCreate apps={activeApps} />);
    await act(async () => {});
    expect(appSelect()).toHaveValue('');
    expect(appSelect()).toBeRequired();
    expect(appSelect().validity.valid).toBe(false);
    expect(screen.queryByRole('option', { name: /unavailable/ })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Maintain it' } });
    fireEvent.click(screen.getByRole('button', { name: /Create/ }));
    expect(api.createFeatureAgent).not.toHaveBeenCalled();
  });
});
