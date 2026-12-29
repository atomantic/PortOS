import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const api = vi.hoisted(() => ({
  updateCosConfig: vi.fn(),
  getCosBudgetUsage: vi.fn(),
  getPersistentMind: vi.fn(),
  getAutomationOptimizer: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const localLlm = vi.hoisted(() => ({
  getLocalLlmStatus: vi.fn(),
  getToolUseModels: vi.fn(),
  installLocalLlmModel: vi.fn(),
}));
// Embeddings are the shared settings.embeddings store (#18296), not CoS config.
const embeddingsApi = vi.hoisted(() => ({
  patchSettingsSlice: vi.fn(),
  getEmbeddingConfig: vi.fn(),
}));
vi.mock('../../../services/apiSystem', () => ({ patchSettingsSlice: embeddingsApi.patchSettingsSlice }));
vi.mock('../../../services/apiMemory', () => ({ getEmbeddingConfig: embeddingsApi.getEmbeddingConfig }));

const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../../services/socket', () => ({ default: socket }));

vi.mock('../../../services/apiAgents.js', () => ({
  updateCosConfig: api.updateCosConfig,
  getCosBudgetUsage: api.getCosBudgetUsage,
  getPersistentMind: api.getPersistentMind,
  getAutomationOptimizer: api.getAutomationOptimizer,
}));
vi.mock('../../../services/apiLocalLlm', () => localLlm);
vi.mock('../../ui/Toast', () => ({ default: toast }));
const ConfigTab = (await import('./ConfigTab')).default;

const config = {
  healthCheckIntervalMs: 900000,
  maxConcurrentAgents: 3,
  maxConcurrentAgentsPerProject: 2,
  maxTotalProcesses: 50,
  alwaysOn: false,
  autoStart: false,
  improvementEnabled: true,
  idleReviewEnabled: true,
};

const configTree = (props = {}) => (
  <MemoryRouter>
    <ConfigTab
      config={config}
      onUpdate={vi.fn()}
      onEvaluate={vi.fn()}
      avatarStyle="svg"
      {...props}
    />
  </MemoryRouter>
);

const renderConfig = (props) => render(configTree(props));
const openGroup = (name) => fireEvent.click(screen.getByRole('heading', { name }).closest('summary'));

beforeEach(() => {
  vi.clearAllMocks();
  api.getAutomationOptimizer.mockResolvedValue(null);
  embeddingsApi.getEmbeddingConfig.mockResolvedValue({ source: 'legacy', provider: 'lmstudio', model: 'text-embedding-nomic-embed-text-v2-moe', endpoint: null, disabled: false });
  api.getCosBudgetUsage.mockResolvedValue({ usage: {} });
  localLlm.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
  localLlm.getToolUseModels.mockResolvedValue({ models: [] });
});

describe('settings disclosures', () => {
  it('opens Capacity directly and keeps an edit and its pending save across disclosures', async () => {
    const save = Promise.withResolvers();
    api.updateCosConfig.mockReturnValueOnce(save.promise);
    const onEvaluate = vi.fn();
    const { container, rerender } = renderConfig({ onEvaluate });
    const summaries = [...container.querySelectorAll('section > details > summary')];
    expect(summaries).toHaveLength(8);
    expect(summaries.every(summary => !summary.parentElement.open)).toBe(true);
    const capacity = summaries[0];
    expect(capacity).toHaveTextContent('Capacity and health');
    fireEvent.click(capacity);
    const agents = screen.getByRole('spinbutton', { name: 'Concurrent agents' });
    expect(agents).toBeVisible();
    act(() => agents.focus());
    fireEvent.change(agents, { target: { value: '7' } });
    rerender(configTree({ config: { ...config, maxConcurrentAgents: 4 }, onEvaluate }));
    expect(agents).toHaveValue(7);
    expect(api.updateCosConfig).not.toHaveBeenCalled();

    fireEvent.keyDown(agents, { key: 'Enter' });
    expect(agents).toHaveFocus();
    fireEvent.click(capacity);
    fireEvent.click(summaries[1]);
    const status = screen.getByTestId('config-save-status');
    expect(status).toBeVisible();
    expect(status).toHaveTextContent('Saving changes');
    await act(async () => save.resolve({ ...config, maxConcurrentAgents: 7 }));
    expect(status).toHaveTextContent('All changes saved');
    fireEvent.click(capacity);
    expect(agents).toBeVisible();
    expect(agents).toHaveValue(7);
    expect(api.updateCosConfig).toHaveBeenCalledTimes(1);
    expect(onEvaluate).not.toHaveBeenCalled();
  });

  it('summarizes quotas with their domain and retries missing usage without reporting it as zero', async () => {
    api.getCosBudgetUsage.mockRejectedValueOnce(new Error('Usage offline'))
      .mockResolvedValueOnce({ usage: { brain: { actions: 4, ms: 300000 } } });
    renderConfig({ config: { ...config, domainBudgets: { brain: { maxActionsPerDay: 12 } } } });
    const section = screen.getByRole('heading', { name: 'Automation guardrails' }).closest('summary');
    expect(await screen.findByText(/Daily usage could not be refreshed/)).toBeVisible();
    fireEvent.click(section);
    const brain = within(screen.getByRole('heading', { name: 'Brain auto-classify' }).closest('article'));
    expect(brain.getByText('Usage unavailable')).toBeVisible();
    expect(brain.queryByText(/0 actions/)).toBeNull();
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' }));
    expect(await brain.findByText('4 actions · 5 min today')).toBeVisible();
    const budget = brain.getByText('Daily budget · 12 actions · Unlimited min');
    expect(budget).toBeVisible();
    expect(budget.parentElement.open).toBe(false);
    fireEvent.click(budget);
    const cap = brain.getByRole('spinbutton', { name: 'Actions/day' });
    expect(cap).toBeVisible();
    expect(cap).toHaveValue(12);
    expect(api.updateCosConfig).not.toHaveBeenCalled();
  });
});

describe('ConfigTab autosave', () => {
  it('disables Force Evaluate while a daemon action is pending', async () => {
    const { rerender } = renderConfig({ pendingAction: 'start' });
    const button = screen.getByRole('button', { name: 'Force Evaluate' });
    expect(button).toBeDisabled();

    await act(async () => rerender(configTree({ pendingAction: null })));
    expect(button).toBeEnabled();
  });

  it('saves checkbox changes as partial updates', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, autonomousJobsEnabled: false });
    const onUpdate = vi.fn();
    renderConfig({ onUpdate });
    openGroup('Work generation and scheduling');

    expect(screen.queryByRole('button', { name: /Edit settings/i })).not.toBeInTheDocument();
    const scheduledJobs = screen.getByRole('checkbox', { name: /Scheduled agent jobs/i });
    expect(scheduledJobs).toBeChecked();
    fireEvent.click(scheduledJobs);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { autonomousJobsEnabled: false },
      { silent: true },
    ));
    await waitFor(() => expect(screen.getByTestId('config-save-status')).toHaveTextContent('All changes saved'));
    expect(scheduledJobs).not.toBeChecked();
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it('keeps Codex chat archiving off until the operator enables it', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, archiveCompletedCodexChats: true });
    renderConfig();
    openGroup('Capacity and health');
    const toggle = screen.getByRole('checkbox', { name: 'Archive completed Codex chats' });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith({ archiveCompletedCodexChats: true }, { silent: true }));
    expect(toggle).toBeChecked();
  });

  it('commits numeric fields on blur and discards an incomplete value', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, maxTotalProcesses: 64 });
    renderConfig();
    openGroup('Capacity and health');

    const processCount = screen.getByRole('spinbutton', { name: 'Process count alert' });
    fireEvent.change(processCount, { target: { value: '' } });
    fireEvent.blur(processCount);
    expect(api.updateCosConfig).not.toHaveBeenCalled();
    expect(processCount).toHaveValue(50);

    fireEvent.change(processCount, { target: { value: '64' } });
    expect(api.updateCosConfig).not.toHaveBeenCalled();
    fireEvent.blur(processCount);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { maxTotalProcesses: 64 },
      { silent: true },
    ));
  });

  it('saves a number once on Enter and keeps focus in the field', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, maxTotalProcesses: 64 });
    renderConfig();
    openGroup('Capacity and health');
    const processCount = screen.getByRole('spinbutton', { name: 'Process count alert' });
    act(() => processCount.focus());
    fireEvent.change(processCount, { target: { value: '64' } });
    fireEvent.keyDown(processCount, { key: 'Enter' });
    expect(document.activeElement).toBe(processCount);
    await act(async () => { fireEvent.keyDown(processCount, { key: 'Enter' }); });
    expect(api.updateCosConfig).toHaveBeenCalledOnce();
    expect(processCount).toHaveValue(64);
  });

  it.each([
    ['Health check interval', 'healthCheckIntervalMs', '4.1', 246_000],
    ['App review cooldown', 'appReviewCooldownMs', '4.1', 246_000],
    ['App review cooldown', 'appReviewCooldownMs', '0.33', 19_800],
    ['App review cooldown', 'appReviewCooldownMs', '0.33333', 20_000],
  ])('saves %s as whole milliseconds for %s = %s minutes', async (label, field, minutes, milliseconds) => {
    api.updateCosConfig.mockResolvedValue({ ...config, [field]: milliseconds });
    renderConfig();
    openGroup(label === 'App review cooldown' ? 'Work generation and scheduling' : 'Capacity and health');

    const input = screen.getByRole('spinbutton', { name: label });
    fireEvent.change(input, { target: { value: minutes } });
    expect(input).toBeValid();
    fireEvent.blur(input);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { [field]: milliseconds },
      { silent: true },
    ));
    await waitFor(() => expect(screen.getByTestId('config-save-status')).toHaveTextContent('All changes saved'));
  });

  it('defaults stallNudgeIdleMinutes to 20, saves valid integers, and rejects out-of-range or fractional values', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, stallNudgeIdleMinutes: 45 });
    renderConfig();
    openGroup('Capacity and health');

    const input = screen.getByRole('spinbutton', { name: 'Nudge a silent agent after (minutes)' });
    expect(input).toHaveValue(20);

    for (const invalid of ['4', '241', '12.5']) {
      fireEvent.change(input, { target: { value: invalid } });
      fireEvent.blur(input);
      expect(api.updateCosConfig).not.toHaveBeenCalled();
      expect(input).toHaveValue(20);
    }

    fireEvent.change(input, { target: { value: '45' } });
    fireEvent.blur(input);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { stallNudgeIdleMinutes: 45 },
      { silent: true },
    ));
  });

  it('restores a failed auto-save and lets the user retry without a success toast', async () => {
    api.updateCosConfig
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValue({ ...config, autonomousJobsEnabled: false });
    const onUpdate = vi.fn();
    renderConfig({ onUpdate });
    openGroup('Work generation and scheduling');

    const scheduledJobs = screen.getByRole('checkbox', { name: /Scheduled agent jobs/i });
    fireEvent.click(scheduledJobs);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('network down'));
    expect(toast.success).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(scheduledJobs).toBeChecked();
    expect(screen.getByRole('alert')).toHaveTextContent('Change those settings to retry');

    fireEvent.click(scheduledJobs);
    await waitFor(() => expect(screen.getByTestId('config-save-status')).toHaveTextContent('All changes saved'));
    expect(api.updateCosConfig).toHaveBeenCalledTimes(2);
    expect(api.updateCosConfig).toHaveBeenLastCalledWith({ autonomousJobsEnabled: false }, { silent: true });
    expect(scheduledJobs).not.toBeChecked();
  });

  it('serializes rapid changes so an older request cannot finish after the newer value', async () => {
    let resolveFirst;
    api.updateCosConfig
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValue({ ...config, autonomousJobsEnabled: true });
    renderConfig();
    openGroup('Work generation and scheduling');

    const scheduledJobs = screen.getByRole('checkbox', { name: /Scheduled agent jobs/i });
    fireEvent.click(scheduledJobs);
    fireEvent.click(scheduledJobs);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledTimes(1));
    expect(api.updateCosConfig).toHaveBeenNthCalledWith(1, { autonomousJobsEnabled: false }, { silent: true });
    await act(async () => {
      resolveFirst({ ...config, autonomousJobsEnabled: false });
    });
    expect(api.updateCosConfig).toHaveBeenCalledTimes(2);
    expect(api.updateCosConfig).toHaveBeenNthCalledWith(2, { autonomousJobsEnabled: true }, { silent: true });
    await waitFor(() => expect(screen.getByTestId('config-save-status')).toHaveTextContent('All changes saved'));
  });
});

// #5857 — the button's own contract is owned by this component, so it is pinned
// here against a direct render instead of through a full ChiefOfStaff page mount
// whose fan-out of mocked reads is what made the page suite flake. The page test
// keeps only the page-owned half (the toast + status-bubble result of the
// handler this button invokes).
describe('Force Evaluate button', () => {
  it('invokes the page handler once per click and explains what it does', async () => {
    const onEvaluate = vi.fn();
    await act(async () => { renderConfig({ onEvaluate }); });

    const button = screen.getByRole('button', { name: /Force Evaluate/i });
    expect(button).toHaveAttribute('title', 'Immediately check for pending tasks and spawn eligible agents');

    fireEvent.click(button);

    expect(onEvaluate).toHaveBeenCalledTimes(1);
    // Evaluating is the page's job — the button must not reach the API or toast
    // on its own, or a failed evaluate would double-report.
    expect(api.updateCosConfig).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('stays available alongside the editable settings', async () => {
    const onEvaluate = vi.fn();
    await act(async () => { renderConfig({ onEvaluate }); });
    openGroup('Work generation and scheduling');

    expect(screen.getByRole('checkbox', { name: /Scheduled agent jobs/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Force Evaluate/i }));
    expect(onEvaluate).toHaveBeenCalledTimes(1);
  });
});

describe('Default Avatar Style dropdown', () => {
  it('saves the selected avatar style', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, avatarStyle: 'cyber' });
    renderConfig({ config: { ...config, avatarStyle: 'svg' } });
    openGroup('Appearance');

    const select = screen.getByRole('combobox', { name: 'Default avatar' });
    expect(select).toBeEnabled();
    expect(select).toHaveValue('svg');

    fireEvent.change(select, { target: { value: 'cyber' } });

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { avatarStyle: 'cyber' },
      { silent: true },
    ));
    expect(select).toHaveValue('cyber');
  });
});

describe('Rigged avatar records in the Default Avatar dropdown', () => {
  const riggedAvatars = [{
    id: 'image3d-1',
    name: 'Example Dancer',
    variant: 'rigged-image3d-1',
    assetUrl: '/api/avatar/model.glb?variant=rigged-image3d-1',
    clip: 'Dance',
    coverage: {
      availableClips: ['Dance'],
      coverageByState: {
        thinking: { covered: false, clip: null },
        ideating: { covered: true, clip: 'Dance' },
      },
      coveredStates: ['ideating'],
      missingStates: ['thinking'],
      complete: false,
    },
  }];

  it('offers verified animated records alongside the built-in styles', async () => {
    await act(async () => { renderConfig({ config: { ...config, avatarStyle: 'svg' }, riggedAvatars }); });
    openGroup('Appearance');

    const select = screen.getByRole('combobox', { name: 'Default avatar' });
    const labels = [...select.options].map((option) => option.text);
    expect(labels).toContain('Digital (SVG)');
    expect(labels.some((label) => label.includes('Example Dancer') && label.includes('rigged 3D'))).toBe(true);
  });

  it('shows the coverage note and saves a selected rigged record', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, avatarStyle: 'rigged-image3d-1' });
    renderConfig({ config: { ...config, avatarStyle: 'svg' }, riggedAvatars });
    openGroup('Appearance');

    const select = screen.getByRole('combobox', { name: 'Default avatar' });
    fireEvent.change(select, { target: { value: 'rigged-image3d-1' } });

    expect(await screen.findByText(/Covered: ideating/)).toBeInTheDocument();
    expect(screen.getByText(/Other states play Dance/)).toBeInTheDocument();

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { avatarStyle: 'rigged-image3d-1' },
      { silent: true },
    ));
  });

  it('warns when the saved rigged record is no longer offered', async () => {
    await act(async () => { renderConfig({ config: { ...config, avatarStyle: 'rigged-image3d-gone' }, riggedAvatars }); });
    openGroup('Appearance');

    expect(screen.getByText(/no longer available/)).toBeInTheDocument();
  });

  it('shows a degraded notice with Retry while keeping built-in avatars and last good records usable', async () => {
    const onRetryRiggedAvatars = vi.fn();
    await act(async () => {
      renderConfig({
        config: { ...config, avatarStyle: 'svg' },
        riggedAvatars,
        riggedAvatarsDegraded: true,
        riggedAvatarsError: Object.assign(new Error('Rigged avatars unavailable (DATABASE_UNAVAILABLE)'), { degraded: true }),
        onRetryRiggedAvatars,
      });
    });
    openGroup('Appearance');

    const select = screen.getByRole('combobox', { name: 'Default avatar' });
    const labels = [...select.options].map((option) => option.text);
    expect(labels).toContain('Digital (SVG)');
    expect(labels.some((label) => label.includes('Example Dancer'))).toBe(true);
    const status = screen.getByText(/Custom rigged avatars could not be refreshed/).closest('[role="status"]');
    expect(status).toBeInTheDocument();
    fireEvent.click(within(status).getByRole('button', { name: 'Retry' }));
    expect(onRetryRiggedAvatars).toHaveBeenCalledTimes(1);
  });
});

describe('persistent mind status', () => {
  it('does not call the profile disabled when this device may not read it', async () => {
    await act(async () => { renderConfig(); });
    openGroup('Persistent Mind');

    expect(screen.queryByText('AI profile disabled')).not.toBeInTheDocument();
    expect(screen.getByText(/^The AI profile needs an operator session/)).toBeInTheDocument();
  });

  it('summarizes the saved profile and links to Mind Settings without attaching a second Mind subscriber', async () => {
    await act(async () => {
      renderConfig({
        config: { ...config, persistentMindProfile: { enabled: true, providerId: 'example-provider', model: 'example-model' } },
      });
    });
    openGroup('Persistent Mind');

    expect(screen.getByText('AI profile · example-provider / example-model')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Mind Settings' })).toHaveAttribute('href', '/cos/mind?panel=settings');
    expect(screen.queryByRole('checkbox', { name: 'Enable persistent mind profile' })).not.toBeInTheDocument();
    expect(api.getPersistentMind).not.toHaveBeenCalled();
    expect(socket.on).not.toHaveBeenCalledWith('cos:mind:status', expect.any(Function));
  });

  it('does not expose the retired global autonomy presets', async () => {
    await act(async () => { renderConfig(); });
    openGroup('Automation guardrails');

    expect(screen.queryByRole('button', { name: 'Standby' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'YOLO' })).not.toBeInTheDocument();
    expect(screen.getByText('Automation guardrails')).toBeInTheDocument();
  });
});

describe('domain guardrails and embeddings', () => {
  it('saves an autonomy mode change immediately', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, domainAutonomy: { cos: 'off' } });
    renderConfig();
    openGroup('Automation guardrails');

    fireEvent.click(within(screen.getByRole('group', { name: 'Chief of Staff auto-run mode' })).getByRole('button', { name: 'Off' }));

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { domainAutonomy: { cos: 'off' } },
      { silent: true },
    ));
  });

  it('restores a failed autonomy mode and accepts the same selection on retry', async () => {
    const savedConfig = { ...config, domainAutonomy: { cos: 'dry-run' } };
    api.updateCosConfig
      .mockRejectedValueOnce(new Error('autonomy save failed'))
      .mockResolvedValue({ ...config, domainAutonomy: { cos: 'off' } });
    renderConfig({ config: savedConfig });
    openGroup('Automation guardrails');
    const group = within(screen.getByRole('group', { name: 'Chief of Staff auto-run mode' }));
    const off = group.getByRole('button', { name: 'Off' });
    const dryRun = group.getByRole('button', { name: 'Dry-run' });

    fireEvent.click(off);
    expect(off).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Change those settings to retry'));
    expect(dryRun).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(off);
    await waitFor(() => expect(screen.getByTestId('config-save-status')).toHaveTextContent('All changes saved'));
    expect(api.updateCosConfig.mock.calls).toEqual([
      [{ domainAutonomy: { cos: 'off' } }, { silent: true }],
      [{ domainAutonomy: { cos: 'off' } }, { silent: true }],
    ]);
    expect(off).toHaveAttribute('aria-pressed', 'true');
  });

  it.each(['fails', 'succeeds'])('keeps a newer autonomy edit pending when the previous save %s', async (firstOutcome) => {
    const firstSucceeds = firstOutcome === 'succeeds';
    const first = Promise.withResolvers();
    const newer = Promise.withResolvers();
    api.updateCosConfig.mockReturnValueOnce(first.promise).mockReturnValueOnce(newer.promise);
    renderConfig({ config: { ...config, domainAutonomy: { cos: 'execute' } } });
    openGroup('Automation guardrails');
    const group = within(screen.getByRole('group', { name: 'Chief of Staff auto-run mode' }));
    const off = group.getByRole('button', { name: 'Off' });
    const dryRun = group.getByRole('button', { name: 'Dry-run' });
    const execute = group.getByRole('button', { name: 'Execute' });

    fireEvent.click(off);
    fireEvent.click(dryRun);
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledTimes(1));

    await act(async () => {
      if (firstSucceeds) first.resolve({ ...config, domainAutonomy: { cos: 'off' } });
      else first.reject(new Error('first failed'));
    });
    expect(api.updateCosConfig).toHaveBeenLastCalledWith({ domainAutonomy: { cos: 'dry-run' } }, { silent: true });
    expect(dryRun).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('config-save-status')).toHaveTextContent('Saving changes');

    await act(async () => { newer.reject(new Error('second failed')); });
    expect(screen.getByRole('alert')).toHaveTextContent('Change those settings to retry');
    expect(firstSucceeds ? off : execute).toHaveAttribute('aria-pressed', 'true');
  });

  it('renders Creative orchestrator inheriting CoS by default and saves explicit overrides and Inherit CoS clears', async () => {
    api.updateCosConfig
      .mockResolvedValueOnce({ ...config, domainAutonomy: { cos: 'dry-run', creative: 'execute' } })
      .mockResolvedValue({ ...config, domainAutonomy: { cos: 'dry-run', creative: null } });
    const { rerender } = renderConfig({
      config: { ...config, domainAutonomy: { cos: 'dry-run' } },
    });
    openGroup('Automation guardrails');

    const group = screen.getByRole('group', { name: 'Creative orchestrator mode' });
    const inheritButton = within(group).getByRole('button', { name: 'Inherit Chief of Staff' });
    expect(inheritButton).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Inheriting Chief of Staff \(Dry-run\)/)).toBeInTheDocument();

    fireEvent.click(within(group).getByRole('button', { name: 'Execute' }));
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { domainAutonomy: { creative: 'execute' } },
      { silent: true },
    ));

    rerender(configTree({ config: { ...config, domainAutonomy: { cos: 'dry-run', creative: 'execute' } } }));
    expect(within(group).getByRole('button', { name: 'Execute' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(group).getByRole('button', { name: 'Inherit Chief of Staff' })).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(within(group).getByRole('button', { name: 'Inherit Chief of Staff' }));
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenLastCalledWith(
      { domainAutonomy: { creative: null } },
      { silent: true },
    ));
    expect(within(group).getByRole('button', { name: 'Inherit Chief of Staff' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('saves the recommended embedding model to the shared settings.embeddings store, not CoS config', async () => {
    localLlm.installLocalLlmModel.mockResolvedValue({ success: true });
    embeddingsApi.patchSettingsSlice.mockResolvedValue({ embeddings: { provider: 'ollama', model: 'nomic-embed-text' } });
    renderConfig();
    openGroup('Memory embeddings');

    // The section shows the resolved backend and links to its one editor.
    expect(await screen.findByText(/legacy Chief of Staff embedding provider/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Configure embeddings' })).toHaveAttribute('href', '/models/embeddings');
    expect(screen.queryByRole('combobox', { name: 'Embedding provider' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Download nomic-embed-text' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use for embeddings' }));

    await waitFor(() => expect(embeddingsApi.patchSettingsSlice).toHaveBeenCalledWith(
      'embeddings',
      { provider: 'ollama', model: 'nomic-embed-text' },
      { silent: true },
    ));
    expect(api.updateCosConfig).not.toHaveBeenCalled();
    expect(await screen.findByText('In use for embeddings')).toBeInTheDocument();
    expect(screen.getByText(/Catalog and memory embed with/)).toHaveTextContent('Ollama · nomic-embed-text');
    expect(screen.queryByRole('button', { name: 'Use for embeddings' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Configure embeddings' })).toBeInTheDocument();
  });

  it.each(['nomic-embed-text', 'nomic-embed-text:latest'])('shows the saved recommendation (%s) without another setup action', async (model) => {
    embeddingsApi.getEmbeddingConfig.mockResolvedValue({ source: 'settings', provider: 'ollama', model, disabled: false });
    renderConfig();
    openGroup('Memory embeddings');

    expect(await screen.findByText('In use for embeddings')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download nomic-embed-text' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use for embeddings' })).not.toBeInTheDocument();
    expect(localLlm.installLocalLlmModel).not.toHaveBeenCalled();
    expect(embeddingsApi.patchSettingsSlice).not.toHaveBeenCalled();
  });

  it('keeps selection retryable when saving fails, even with the same model in legacy settings', async () => {
    embeddingsApi.getEmbeddingConfig.mockResolvedValue({
      source: 'legacy', provider: 'ollama', model: 'nomic-embed-text', disabled: false,
    });
    localLlm.installLocalLlmModel.mockResolvedValue({ success: true });
    embeddingsApi.patchSettingsSlice.mockRejectedValue(new Error('Save unavailable'));
    renderConfig();
    openGroup('Memory embeddings');

    await screen.findByText(/legacy Chief of Staff embedding provider/);
    fireEvent.click(screen.getByRole('button', { name: 'Download nomic-embed-text' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use for embeddings' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Save unavailable'));
    expect(screen.getByRole('button', { name: 'Use for embeddings' })).toBeEnabled();
    expect(screen.queryByText('In use for embeddings')).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('saves a budget cap when its number field loses focus', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, domainBudgets: { brain: { maxActionsPerDay: 5 } } });
    renderConfig();
    openGroup('Automation guardrails');
    fireEvent.click(screen.getAllByText(/^Daily budget ·/)[0]);

    const actionsPerDay = screen.getAllByRole('spinbutton', { name: 'Actions/day' })[0];
    fireEvent.change(actionsPerDay, { target: { value: '5' } });
    fireEvent.blur(actionsPerDay);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { domainBudgets: { brain: { maxActionsPerDay: 5 } } },
      { silent: true },
    ));
  });

  it('restores a failed budget cap and accepts the same value on retry', async () => {
    const savedConfig = { ...config, domainBudgets: { brain: { maxActionsPerDay: 5 } } };
    api.updateCosConfig
      .mockRejectedValueOnce(new Error('budget save failed'))
      .mockResolvedValue({ ...config, domainBudgets: { brain: { maxActionsPerDay: null } } });
    renderConfig({ config: savedConfig });
    openGroup('Automation guardrails');
    fireEvent.click(screen.getAllByText(/^Daily budget ·/)[0]);
    const actionsPerDay = () => screen.getAllByRole('spinbutton', { name: 'Actions/day' })[0];

    fireEvent.change(actionsPerDay(), { target: { value: '' } });
    fireEvent.blur(actionsPerDay());
    expect(actionsPerDay()).toHaveDisplayValue('');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Change those settings to retry'));
    expect(actionsPerDay()).toHaveValue(5);

    fireEvent.change(actionsPerDay(), { target: { value: '' } });
    fireEvent.blur(actionsPerDay());
    await waitFor(() => expect(screen.getByTestId('config-save-status')).toHaveTextContent('All changes saved'));
    expect(api.updateCosConfig.mock.calls).toEqual([
      [{ domainBudgets: { brain: { maxActionsPerDay: null } } }, { silent: true }],
      [{ domainBudgets: { brain: { maxActionsPerDay: null } } }, { silent: true }],
    ]);
    expect(actionsPerDay()).toHaveDisplayValue('');
  });
});

describe('approval gates', () => {
  it('saves a safety-kind change', async () => {
    api.updateCosConfig.mockResolvedValue({
      ...config, safetyKindApproval: { alwaysApproveKinds: ['content', 'outbound-message'] },
    });
    renderConfig();
    openGroup('Automation guardrails');
    await screen.findByText('Approval gates');

    fireEvent.click(screen.getByRole('checkbox', { name: /^Media publication/ }));
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { safetyKindApproval: { alwaysApproveKinds: ['content', 'outbound-message'] } },
      { silent: true },
    ));
  });

  it('rolls a failed number edit back to a refreshed server value', async () => {
    const pending = Promise.withResolvers();
    api.updateCosConfig.mockReturnValueOnce(pending.promise);
    const { rerender } = renderConfig({ config: { ...config, stallNudgeIdleMinutes: 40 } });
    openGroup('Capacity and health');
    const minutes = screen.getByRole('spinbutton', { name: 'Nudge a silent agent after (minutes)' });

    fireEvent.change(minutes, { target: { value: '30' } });
    fireEvent.blur(minutes);
    rerender(configTree({ config: { ...config, stallNudgeIdleMinutes: 45 } }));
    expect(minutes).toHaveValue(30);

    await act(async () => { pending.reject(new Error('synthetic save failure')); });
    expect(screen.getByRole('alert')).toHaveTextContent('Change those settings to retry');
    expect(minutes).toHaveValue(45);
  });

  it('holds only public action by default', async () => {
    renderConfig();
    openGroup('Automation guardrails');
    await screen.findByText('Approval gates');

    expect(screen.getByRole('checkbox', { name: /Hold for approval/ })).toBeChecked();
    for (const held of [/^Public posts/, /^Outbound messages/, /^Media publication/]) {
      expect(screen.getByRole('checkbox', { name: held })).toBeChecked();
    }
    for (const notHeld of [/^Federation/, /^External PR/]) {
      expect(screen.getByRole('checkbox', { name: notHeld })).not.toBeChecked();
    }
  });

  it('excludes a failed safety kind change from the next queued full-list write', async () => {
    const first = Promise.withResolvers();
    const newer = Promise.withResolvers();
    api.updateCosConfig.mockReturnValueOnce(first.promise).mockReturnValueOnce(newer.promise);
    renderConfig();
    openGroup('Automation guardrails');
    const publish = screen.getByRole('checkbox', { name: /^Media publication/ });
    const federation = screen.getByRole('checkbox', { name: /^Federation/ });

    fireEvent.click(publish);
    fireEvent.click(federation);
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledTimes(1));
    expect(publish).not.toBeChecked();
    expect(federation).toBeChecked();

    await act(async () => { first.reject(new Error('safety save failed')); });
    expect(api.updateCosConfig).toHaveBeenLastCalledWith(
      { safetyKindApproval: { alwaysApproveKinds: ['content', 'outbound-message', 'publish', 'federation'] } },
      { silent: true },
    );
    expect(publish).toBeChecked();
    expect(federation).toBeChecked();

    await act(async () => {
      newer.resolve({ ...config, safetyKindApproval: { alwaysApproveKinds: ['content', 'outbound-message', 'publish', 'federation'] } });
    });
    expect(publish).toBeChecked();
    expect(federation).toBeChecked();
    expect(screen.getByRole('alert')).toHaveTextContent('Change those settings to retry');
  });

  it('shows a saved safety list that omits a kind', async () => {
    renderConfig({
      config: {
        ...config,
        safetyKindApproval: { enabled: false, alwaysApproveKinds: ['content'] },
      },
    });
    openGroup('Automation guardrails');
    await screen.findByText('Approval gates');
    expect(screen.getByRole('checkbox', { name: /Hold for approval/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^Public posts/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^Outbound messages/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^Federation/ })).not.toBeChecked();
  });
});

describe('boot startup compatibility', () => {
  it('shows alwaysOn as the boot setting and clears the legacy alias when autosaving it off', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, alwaysOn: false, autoStart: false });
    renderConfig({ config: { ...config, alwaysOn: true, autoStart: true } });
    openGroup('Capacity and health');

    const toggle = screen.getByRole('checkbox', { name: /Start on server boot/i });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { alwaysOn: false, autoStart: false },
      { silent: true },
    ));
  });
});

describe('heading hierarchy and section labels', () => {
  it('renders h2 -> h3 -> h4 with no skipped levels and labels each section by its h3', async () => {
    const { container } = renderConfig();
    openGroup('Automation guardrails');
    await screen.findByRole('heading', { level: 2, name: 'Chief of Staff settings' });
    expect(container.querySelectorAll('h5, h6')).toHaveLength(0);
    expect(screen.getByRole('heading', { level: 4, name: 'Approval gates' })).toBeInTheDocument();

    const sections = [...container.querySelectorAll('section[aria-labelledby]')];
    expect(sections).toHaveLength(8);
    for (const section of sections) {
      const target = document.getElementById(section.getAttribute('aria-labelledby'));
      expect(target).not.toBeNull();
      expect(target.tagName).toBe('H3');
    }
  });
});

describe('active autonomy mode text contrast tokens', () => {
  it('uses the on-warning token for the active Dry-run mode', async () => {
    renderConfig({ config: { ...config, domainAutonomy: { cos: 'dry-run' } } });
    openGroup('Automation guardrails');
    const dryRun = within(await screen.findByRole('group', { name: 'Chief of Staff auto-run mode' })).getByRole('button', { name: 'Dry-run' });
    expect(dryRun).toHaveAttribute('aria-pressed', 'true');
    expect(dryRun).toHaveClass('text-port-on-warning');
    expect(dryRun).not.toHaveClass('text-port-bg');
  });

  it('uses the on-success token for the active Execute mode', async () => {
    renderConfig({ config: { ...config, domainAutonomy: { cos: 'execute' } } });
    openGroup('Automation guardrails');
    const execute = within(await screen.findByRole('group', { name: 'Chief of Staff auto-run mode' })).getByRole('button', { name: 'Execute' });
    expect(execute).toHaveAttribute('aria-pressed', 'true');
    expect(execute).toHaveClass('text-port-on-success');
    expect(execute).not.toHaveClass('text-white');
  });
});

describe('disk space and performance settings', () => {
  it('defaults to one native claim coordinator and saves only the configured lane limit', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, resourceGuard: { maxNativeClaimCoordinators: 2 } });
    renderConfig();
    openGroup('Disk space and performance');
    const input = screen.getByRole('spinbutton', { name: 'Native claim coordinators' });
    expect(input).toHaveValue(1);
    expect(input).toHaveAttribute('max', '4');
    fireEvent.change(input, { target: { value: '2' } });
    fireEvent.blur(input);
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith({ resourceGuard: { maxNativeClaimCoordinators: 2 } }, { silent: true }));
  });

  it('leaves automatic clearing off until the user grants it, and saves only that field', async () => {
    api.updateCosConfig.mockResolvedValue({ ...config, resourceGuard: { enabled: true, minFreeGb: 20, performanceAlerts: true, autoClearCaches: true } });
    renderConfig();
    openGroup('Disk space and performance');
    expect(screen.getByRole('checkbox', { name: 'Watch this machine' })).toBeChecked();
    const grant = screen.getByRole('checkbox', { name: 'Clear caches automatically' });
    expect(grant).not.toBeChecked();
    fireEvent.click(grant);
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith({ resourceGuard: { autoClearCaches: true } }, { silent: true }));
  });
});
