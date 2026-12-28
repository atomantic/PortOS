import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import TaskAddForm from './TaskAddForm';
import { __resetToolUseModelIdsCache } from '../../hooks/useToolUseModelIds.js';

const api = vi.hoisted(() => ({
  getCosPopularTemplates: vi.fn(),
  getCodeReviewDefaults: vi.fn(),
  // Back the reviewer table's Model column (useReviewerModelOptions).
  getLocalLlmStatus: vi.fn(),
  getProviders: vi.fn(),
  getAppWorkTracker: vi.fn(),
  getAppRepositorySources: vi.fn(),
  applyCosTaskTemplate: vi.fn(),
  deleteCosTaskTemplate: vi.fn(),
  addCosTask: vi.fn(),
  getOrchestrationProfiles: vi.fn(),
  // Declared so the render-path assertion below is real: the picker must read the
  // cached catalog off the provider payload, never fetch one of its own (#6306).
  getCodexModels: vi.fn(),
  // The shared selector resolves a COMPOSITE pin the caller's preset list cannot
  // name against this catalog, and fetches it ONLY in that case.
  getProviderCatalog: vi.fn(),
}));

// useAssignableInstances reads the instance registry straight off apiSystem, so
// the picker (#4520) has to be driven from there rather than the `api` barrel.
const apiSystem = vi.hoisted(() => ({ getAssignableInstances: vi.fn() }));
// `highlightToolUse` on the main picker (#7588) pulls in the authoritative
// tool-use capability fetch — mock it so the suite never issues a real request.
// Resolved to empty here (not just in the top describe's beforeEach) so every
// describe below that clears mocks without re-seeding it still renders without
// unhandled fetch, since `vi.clearAllMocks()` clears calls but keeps this default.
const apiLocalLlm = vi.hoisted(() => ({ getToolUseModels: vi.fn().mockResolvedValue({ models: [] }), getVisionModels: vi.fn().mockResolvedValue({ models: [] }) }));
const featureGate = vi.hoisted(() => ({ quickTemplatesEnabled: true }));
const toast = vi.hoisted(() => {
  const toastFn = vi.fn();
  toastFn.success = vi.fn();
  toastFn.error = vi.fn();
  toastFn.warning = vi.fn();
  return toastFn;
});
vi.mock('../../services/apiInstances', () => apiSystem);
vi.mock('../../services/apiAgents.js', () => ({
  getCosPopularTemplates: api.getCosPopularTemplates,
  applyCosTaskTemplate: api.applyCosTaskTemplate,
  deleteCosTaskTemplate: api.deleteCosTaskTemplate,
  addCosTask: api.addCosTask,
  getOrchestrationProfiles: api.getOrchestrationProfiles,
}));
vi.mock('../../services/apiReview.js', () => ({ getCodeReviewDefaults: api.getCodeReviewDefaults }));
vi.mock('../../services/apiProviders.js', () => ({
  getProviders: api.getProviders,
  getCodexModels: api.getCodexModels,
  getProviderCatalog: api.getProviderCatalog,
}));
vi.mock('../../services/apiApps.js', () => ({
  getAppWorkTracker: api.getAppWorkTracker,
  getAppRepositorySources: api.getAppRepositorySources,
}));
vi.mock('../../services/apiLocalLlm', () => ({ ...apiLocalLlm, getLocalLlmStatus: api.getLocalLlmStatus }));
vi.mock('../../hooks/useInstanceFeatures', () => ({
  useInstanceFeatures: () => ({
    isFeatureEnabled: (featureId) => featureId === 'cos-task-templates' ? featureGate.quickTemplatesEnabled : true,
  }),
}));
vi.mock('../ui/Toast', () => ({ default: toast }));

beforeEach(() => {
  featureGate.quickTemplatesEnabled = true;
  localStorage.removeItem('portos-cos-quick-templates-expanded');
});

const worktreeToggle = () => screen.getByTitle(/isolated git worktree/i).closest('label').querySelector('input');
const openPrToggle = () => screen.getByTitle(/Open a pull request/i).closest('label').querySelector('input');
const planOnlyToggle = () => screen.getByLabelText(/Plan & file issue/i);

describe('TaskAddForm responsive layout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetToolUseModelIdsCache();
    api.getCosPopularTemplates.mockResolvedValue({ templates: [] });
    api.getCodeReviewDefaults.mockResolvedValue(null);
    api.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    api.getProviders.mockResolvedValue({ providers: [] });
    api.getAppWorkTracker.mockResolvedValue({ resolved: 'github' });
    api.getAppRepositorySources.mockResolvedValue({
      issueTargets: {
        default: 'origin',
        canChoose: false,
        origin: { fullName: 'example-org/example-app' },
        upstream: { fullName: 'example-org/example-app' },
      },
    });
    api.applyCosTaskTemplate.mockResolvedValue({ success: true });
    api.getOrchestrationProfiles.mockResolvedValue({ profiles: [] });
    apiSystem.getAssignableInstances.mockResolvedValue({ instances: [] });
    // Nothing authoritative by default, so the id regex alone decides.
    apiLocalLlm.getToolUseModels.mockResolvedValue({ models: [] });
  });

  it('focuses the queue composer on a new task request and preserves an existing draft', async () => {
    const props = { queueFirst: true, providers: [], apps: [], onTaskAdded: vi.fn() };
    const { rerender } = render(<TaskAddForm {...props} focusRequest="initial" />);
    await act(async () => {});
    const description = screen.getByRole('textbox', { name: 'Task description (required)' });
    expect(description).toHaveFocus();
    fireEvent.change(description, { target: { value: 'Keep this draft' } });
    screen.getByRole('button', { name: 'Task configuration' }).focus();

    await act(async () => { rerender(<TaskAddForm {...props} focusRequest="reopened" />); });
    expect(description).toHaveFocus();
    expect(description).toHaveValue('Keep this draft');
  });

  it('hides quick templates and skips their fetch when the feature is disabled', async () => {
    featureGate.quickTemplatesEnabled = false;
    api.getCosPopularTemplates.mockResolvedValue({
      templates: [{ id: 'hidden-template', name: 'Hidden Template', description: 'Not shown', isBuiltin: true }],
    });

    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);

    await waitFor(() => expect(screen.getByPlaceholderText('Task description *')).toBeInTheDocument());
    expect(screen.queryByText('Quick Templates')).toBeNull();
    expect(screen.queryByRole('button', { name: /Save Template/i })).toBeNull();
    expect(api.getCosPopularTemplates).not.toHaveBeenCalled();
  });

  it('announces execution mode and the current queue position', async () => {
    const user = userEvent.setup();
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);

    const mode = within(screen.getByRole('group', { name: 'Execution mode' }));
    expect(mode.getByRole('button', { name: 'Direct', pressed: true })).toBeInTheDocument();
    await user.click(mode.getByRole('button', { name: 'Orchestrated', pressed: false }));
    expect(mode.getByRole('button', { name: 'Orchestrated', pressed: true })).toBeInTheDocument();
    expect(mode.getByRole('button', { name: 'Direct', pressed: false })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Queue: Bottom' }));
    expect(screen.getByRole('button', { name: 'Queue: Top' })).toBeInTheDocument();
  });

  it('can submit the full form with Quick Templates disabled', async () => {
    localStorage.clear();
    featureGate.quickTemplatesEnabled = false;
    api.addCosTask.mockResolvedValue({ id: 'example-task' });
    const user = userEvent.setup();
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);

    await user.type(screen.getByRole('textbox', { name: /Task description/ }), 'Inspect the example app');
    const submit = screen.getByRole('button', { name: 'Add' });
    expect(submit).toHaveClass('port-btn', 'port-btn-primary', 'min-h-[44px]');
    await user.click(submit);

    expect(api.addCosTask).toHaveBeenCalledWith(expect.objectContaining({ description: 'Inspect the example app' }), { silent: true });
    expect(screen.getByRole('textbox', { name: /Task description/ })).toHaveValue('');
  });

  it.each([
    ['full', {}], ['compact', { compact: true }], ['queue', { queueFirst: true }],
  ])('does not launch from an IME confirmation in the %s form', async (_variant, props) => {
    localStorage.clear();
    api.addCosTask.mockResolvedValue({ id: 'example-task' });
    render(<TaskAddForm {...props} providers={[]} apps={[]} onTaskAdded={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: /Task description/ });
    fireEvent.change(input, { target: { value: 'Inspect the example app' } });

    await act(async () => { fireEvent.keyDown(input, { key: 'Enter', isComposing: true }); });
    expect(api.addCosTask).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 }); });
    expect(api.addCosTask).not.toHaveBeenCalled();

    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(api.addCosTask).toHaveBeenCalledTimes(1);
  });

  it('leaves the Digital Twin out unless the task opts in, then clears the opt-in', async () => {
    localStorage.clear();
    api.addCosTask.mockResolvedValue({ id: 'example-task' });
    const user = userEvent.setup();
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);
    const description = screen.getByRole('textbox', { name: /Task description/ });

    const toggle = await screen.findByLabelText('Include Digital Twin');
    expect(toggle).not.toBeChecked();
    await user.type(description, 'Tune the example config');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(api.addCosTask.mock.calls[0][0].includeDigitalTwin).toBeUndefined();

    await user.click(toggle);
    await user.type(description, 'Draft a post in my voice');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(api.addCosTask).toHaveBeenLastCalledWith(expect.objectContaining({ includeDigitalTwin: true }), { silent: true });
    await waitFor(() => expect(screen.getByLabelText('Include Digital Twin')).not.toBeChecked());
  });

  it('defaults the Auto-merge toggle from the app and submits the per-task choice', async () => {
    localStorage.clear();
    api.addCosTask.mockResolvedValue({ id: 'example-task' });
    const user = userEvent.setup();
    render(<TaskAddForm providers={[]} apps={[{ id: 'example-app', name: 'Example App', useAutoMerge: true }]} defaultApp="example-app" onTaskAdded={vi.fn()} />);

    const toggle = await screen.findByLabelText('Auto-merge');
    expect(toggle).toBeChecked();
    await user.click(toggle);
    await user.type(screen.getByRole('textbox', { name: /Task description/ }), 'Inspect the example app');
    await user.click(screen.getByRole('button', { name: 'Add' }));

    expect(api.addCosTask).toHaveBeenCalledWith(expect.objectContaining({ useAutoMerge: false }), { silent: true });
  });

  it('does not submit twice while the first request is pending', async () => {
    localStorage.clear();
    let resolveTask;
    api.addCosTask.mockReturnValue(new Promise((resolve) => { resolveTask = resolve; }));
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);

    const input = screen.getByRole('textbox', { name: /Task description/ });
    fireEvent.change(input, { target: { value: 'Submit once' } });
    const button = screen.getByRole('button', { name: 'Add' });
    fireEvent.click(button);
    fireEvent.click(button);

    expect(api.addCosTask).toHaveBeenCalledTimes(1);
    await act(async () => { resolveTask({ id: 'example-task' }); });
    await waitFor(() => expect(button).not.toBeDisabled());
  });

  it.each([false, true])('keeps a new app selection after restoring a draft (deferred apps: %s)', async (deferred) => {
    localStorage.clear();
    localStorage.setItem('portos-cos-task-description-draft', JSON.stringify({ description: 'Inspect the selected app', app: 'draft-app' }));
    api.addCosTask.mockResolvedValue({ id: 'example-task' });
    const user = userEvent.setup();
    const apps = [{ id: 'draft-app', name: 'Draft App' }, { id: 'chosen-app', name: 'Chosen App' }];
    const props = { providers: [], defaultApp: 'chosen-app', onTaskAdded: vi.fn() };
    const { rerender } = render(<TaskAddForm {...props} apps={deferred ? [] : apps} />);
    if (deferred) rerender(<TaskAddForm {...props} apps={apps} />);
    await waitFor(() => expect(screen.getByLabelText('Target application')).toHaveValue('draft-app'));

    await user.selectOptions(screen.getByLabelText('Target application'), 'chosen-app');
    expect(screen.getByLabelText('Target application')).toHaveValue('chosen-app');
    rerender(<TaskAddForm {...props} apps={[...apps]} />);
    await user.click(screen.getByRole('button', { name: 'Add' }));

    expect(api.addCosTask).toHaveBeenCalledWith(expect.objectContaining({ app: 'chosen-app' }), { silent: true });
  });

  it('keeps the target app selector on the main queue-first form', async () => {
    localStorage.clear();
    api.addCosTask.mockResolvedValue({ id: 'example-task' });
    const user = userEvent.setup();
    render(<TaskAddForm queueFirst providers={[]} defaultApp="first-app"
      apps={[{ id: 'first-app', name: 'First App' }, { id: 'chosen-app', name: 'Chosen App' }]}
      onTaskAdded={vi.fn()} />);

    const appSelect = screen.getByLabelText('Target application');
    expect(appSelect).toHaveValue('first-app');
    expect(appSelect.closest('#task-configuration')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Task configuration' })).not.toBeInTheDocument();

    await user.selectOptions(appSelect, 'chosen-app');
    await user.type(screen.getByRole('textbox', { name: /Task description/ }), 'Inspect the chosen app');
    await user.click(screen.getByRole('button', { name: 'Add task' }));

    expect(api.addCosTask).toHaveBeenCalledWith(expect.objectContaining({
      app: 'chosen-app',
      description: 'Inspect the chosen app',
    }), { silent: true });
  });

  it('names known reviewer presets and uses the picker fallback for missing presets', async () => {
    api.getCodeReviewDefaults.mockResolvedValue({
      reviewers: ['provider:selection-example', 'provider:retired-preset'],
    });
    api.getProviders.mockResolvedValue({ providers: [{ id: 'selection-example', name: 'Example review preset' }] });
    render(<MemoryRouter><TaskAddForm queueFirst providers={[]} defaultApp="example-app"
      apps={[{ id: 'example-app', name: 'Example App', defaultUseWorktree: true, defaultOpenPR: true, defaultPrCompletion: 'review-then-merge' }]} /></MemoryRouter>);

    await waitFor(() => expect(screen.getByLabelText('Task execution summary'))
      .toHaveTextContent('Review: Example review preset, retired-preset'));
  });

  // #7796: hiding configuration must not reset the draft or silently change
  // app completion defaults, and a failed submission must remain retryable.
  it('keeps queue settings inline and retains drafts across collapse and failed submission', async () => {
    localStorage.clear();
    const user = userEvent.setup();
    const added = vi.fn();
    api.getCosPopularTemplates.mockResolvedValue({ templates: [{ id: 'example-template', name: 'Inspect example', description: 'Inspect example', isBuiltin: true }] });
    api.getCodeReviewDefaults.mockResolvedValue({ reviewers: ['codex'] });
    api.addCosTask.mockRejectedValueOnce(new Error('Queue unavailable'))
      .mockResolvedValueOnce({ id: 'example-task', status: 'pending' });
    render(<MemoryRouter><TaskAddForm queueFirst providers={[]} defaultApp="example-app"
      apps={[{ id: 'example-app', name: 'Example App', defaultUseWorktree: true, defaultOpenPR: true, defaultPrCompletion: 'review-then-merge' }]}
      onTaskAdded={added} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByLabelText('Task execution summary')).toHaveTextContent('Review: Codex'));
    expect(screen.queryByLabelText('AI provider')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Attach screenshots')).toBeInTheDocument();
    expect(screen.getByLabelText('Attach files')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Inspect example/ })).toBeVisible();
    await user.type(screen.getByRole('textbox', { name: /Task description/ }), 'Inspect synthetic queue');
    const configuration = screen.getByRole('button', { name: 'Task configuration' });
    expect(configuration).toHaveAttribute('aria-expanded', 'false');
    expect(configuration).not.toHaveAttribute('aria-controls');
    await user.click(configuration);
    expect(configuration).toHaveAttribute('aria-expanded', 'true');
    expect(configuration).toHaveAttribute('aria-controls', 'task-configuration');
    expect(screen.getByRole('region', { name: 'Task configuration' })).toHaveAttribute('id', 'task-configuration');
    expect(openPrToggle()).toBeChecked();
    expect(worktreeToggle()).toBeChecked();
    await user.click(worktreeToggle());
    await user.selectOptions(screen.getByLabelText('When done'), 'commit-push');
    expect(screen.getByLabelText('When done')).toHaveValue('commit-push');
    await user.click(configuration);
    expect(configuration).not.toHaveAttribute('aria-controls');
    expect(screen.queryByRole('region', { name: 'Task configuration' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Task execution summary')).toHaveTextContent('Direct checkout · Commit and push to default branch');
    await user.click(screen.getByRole('button', { name: 'Add task' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Queue unavailable'));
    expect(screen.getByRole('textbox', { name: /Task description/ })).toHaveValue('Inspect synthetic queue');
    expect(added).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Task configuration' }));
    expect(screen.getByLabelText('When done')).toHaveValue('commit-push');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add task' }));
    await waitFor(() => expect(added).toHaveBeenCalledWith({ id: 'example-task', status: 'pending' }, { position: 'bottom' }));
    expect(api.addCosTask).toHaveBeenLastCalledWith(expect.objectContaining({
      app: 'example-app', description: 'Inspect synthetic queue', useWorktree: false,
      openPR: false, whenDone: 'commit-push',
    }), { silent: true });
    expect(screen.getByRole('textbox', { name: /Task description/ })).toHaveValue('');
  });

  it('keeps PR completion controls full-width on mobile', async () => {
    render(
      <TaskAddForm
        providers={[]}
        apps={[{
          id: 'example-app',
          name: 'Example App',
          repoPath: 'example.com/repo',
          defaultOpenPR: true,
          defaultPrCompletion: 'review-then-merge'
        }]}
        defaultApp="example-app"
        onTaskAdded={vi.fn()}
      />
    );

    await waitFor(() => expect(screen.getByText('Add local / CLI')).toBeInTheDocument());

    const options = screen.getByRole('form', { name: 'Add new task' }).querySelector('div.grid');
    expect(options).toHaveClass('grid-cols-1');
    expect(options).not.toHaveClass('grid-cols-2');
  });

  it('disables worktree and PR with an explanation only for a non-git app', async () => {
    const apps = [
      { id: 'git-app', name: 'Git App', repoPath: 'example.com/git', isGitRepo: true },
      { id: 'plain-app', name: 'Plain App', repoPath: 'example.com/plain', isGitRepo: false },
    ];
    render(<TaskAddForm providers={[]} apps={apps} defaultApp="git-app" onTaskAdded={vi.fn()} />);
    await waitFor(() => expect(worktreeToggle()).toBeChecked());
    expect(worktreeToggle()).toBeEnabled();
    expect(screen.queryByText(/is not a git repository/)).toBeNull();

    fireEvent.change(screen.getByLabelText('Target application'), { target: { value: 'plain-app' } });
    await waitFor(() => expect(worktreeToggle()).toBeDisabled());
    expect(worktreeToggle()).not.toBeChecked();
    expect(openPrToggle()).toBeDisabled();
    expect(openPrToggle()).not.toBeChecked();
    expect(screen.getByText(/Plain App is not a git repository/)).toBeInTheDocument();
  });

  it('restores the description draft and clears it after a successful submit', async () => {
    const user = userEvent.setup();
    const description = 'Keep this task after an accidental navigation';
    localStorage.setItem('portos-cos-task-description-draft', JSON.stringify({ description, app: 'draft-app' }));
    api.addCosTask.mockResolvedValue({ success: true });

    const apps = [
      { id: 'draft-app', name: 'Draft App', repoPath: 'example.com/draft' },
      { id: 'current-app', name: 'Current App', repoPath: 'example.com/current' },
    ];
    const { unmount } = render(<TaskAddForm providers={[]} apps={apps} defaultApp="current-app" onTaskAdded={vi.fn()} />);
    expect(screen.getByPlaceholderText('Task description *')).toHaveValue(description);
    expect(screen.getByLabelText('Target application')).toHaveValue('draft-app');

    unmount();
    render(<TaskAddForm providers={[]} apps={apps} defaultApp="current-app" onTaskAdded={vi.fn()} />);
    const descriptionInput = screen.getByPlaceholderText('Task description *');
    await user.click(descriptionInput);
    await user.type(descriptionInput, ' with more detail');
    expect(JSON.parse(localStorage.getItem('portos-cos-task-description-draft'))).toEqual({
      description: `${description} with more detail`,
      app: 'draft-app',
    });

    await user.click(screen.getByRole('button', { name: /^Add$/ }));
    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    expect(localStorage.getItem('portos-cos-task-description-draft')).toBeNull();
  });

  it('passes the persisted task to queue views immediately after submission', async () => {
    const user = userEvent.setup();
    const onTaskAdded = vi.fn();
    const task = { id: 'task-new', description: 'Appear immediately', status: 'pending', metadata: {} };
    api.addCosTask.mockResolvedValue(task);
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={onTaskAdded} />);

    await user.type(screen.getByPlaceholderText('Task description *'), task.description);
    await user.click(screen.getByRole('button', { name: /^Add$/ }));

    await waitFor(() => expect(onTaskAdded).toHaveBeenCalledWith(task, { position: 'bottom' }));
  });

  it('keeps the description draft when submission fails', async () => {
    const user = userEvent.setup();
    api.addCosTask.mockRejectedValue(new Error('Unable to add task'));
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);

    const descriptionInput = screen.getByPlaceholderText('Task description *');
    await user.type(descriptionInput, 'Retry this task');
    await user.click(screen.getByRole('button', { name: /^Add$/ }));

    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    expect(descriptionInput).toHaveValue('Retry this task');
    expect(JSON.parse(localStorage.getItem('portos-cos-task-description-draft'))).toEqual({
      description: 'Retry this task',
      app: null,
    });
  });

  it('does not submit a stale restored app while app options are unavailable', async () => {
    const user = userEvent.setup();
    localStorage.setItem('portos-cos-task-description-draft', JSON.stringify({
      description: 'Use the current app safely',
      app: 'stale-app',
    }));
    api.addCosTask.mockResolvedValue({ success: true });
    render(<TaskAddForm providers={[]} apps={[]} defaultApp="current-app" onTaskAdded={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: /^Add$/ }));
    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    expect(api.addCosTask.mock.calls[0][0].app).toBe('current-app');
  });

  // #6219: ReviewerPicker gets no `defaults` prop wired, the submit payload
  // unconditionally spread all eight reviewer fields whenever review-then-merge
  // was active — even when the picker was never touched — freezing today's
  // Code Review Defaults into the new task's metadata permanently.
  describe('reviewer defaults inheritance (#6219)', () => {
    const REVIEWER_PAYLOAD_KEYS = [
      'reviewers', 'usernames', 'optionalReviewers', 'reviewerMaxRounds',
      'reviewerModels', 'reviewerEfforts', 'reviewStopMode', 'reviewerApplies',
    ];
    const app = {
      id: 'example-app',
      name: 'Example App',
      repoPath: 'example.com/repo',
      defaultOpenPR: true,
      defaultPrCompletion: 'review-then-merge',
    };

    it('leaves every reviewer field absent when the picker is never touched', async () => {
      const user = userEvent.setup();
      api.getCodeReviewDefaults.mockResolvedValue({
        reviewers: ['copilot', 'claude'], usernames: [], optionalReviewers: [],
        reviewerMaxRounds: {}, stopMode: 'all', reviewerApplies: false,
      });
      api.addCosTask.mockResolvedValue({ success: true });
      render(<TaskAddForm providers={[]} apps={[app]} defaultApp="example-app" onTaskAdded={vi.fn()} />);

      await waitFor(() => expect(screen.getByText('Add local / CLI')).toBeInTheDocument());
      await user.type(screen.getByPlaceholderText('Task description *'), 'Fix the bug');
      await user.click(screen.getByRole('button', { name: /^Add$/ }));

      await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
      const payload = api.addCosTask.mock.calls.at(-1)[0];
      for (const key of REVIEWER_PAYLOAD_KEYS) expect(payload).not.toHaveProperty(key);
    });

    it('sends only the field the user actually changed', async () => {
      const user = userEvent.setup();
      api.getCodeReviewDefaults.mockResolvedValue({
        reviewers: ['copilot', 'claude'], usernames: [], optionalReviewers: [],
        reviewerMaxRounds: {}, stopMode: 'all', reviewerApplies: false,
      });
      api.addCosTask.mockResolvedValue({ success: true });
      render(<TaskAddForm providers={[]} apps={[app]} defaultApp="example-app" onTaskAdded={vi.fn()} />);

      await waitFor(() => expect(screen.getByText('Add local / CLI')).toBeInTheDocument());
      const stopModeSelect = await screen.findByLabelText('Stop mode:');
      await user.selectOptions(stopModeSelect, 'on-clean');

      await user.type(screen.getByPlaceholderText('Task description *'), 'Fix the bug');
      await user.click(screen.getByRole('button', { name: /^Add$/ }));

      await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
      const payload = api.addCosTask.mock.calls.at(-1)[0];
      expect(payload.reviewStopMode).toBe('on-clean');
      for (const key of REVIEWER_PAYLOAD_KEYS) {
        if (key === 'reviewStopMode') continue;
        expect(payload).not.toHaveProperty(key);
      }
    });
  });

  it('restores a plain-text draft from the previous storage format', async () => {
    localStorage.setItem('portos-cos-task-description-draft', 'Legacy task draft');
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);

    await waitFor(() => expect(screen.getByPlaceholderText('Task description *')).toHaveValue('Legacy task draft'));
  });

  it('sends OpenCode Ollama thinking, effort, and temperature overrides with the task', async () => {
    const user = userEvent.setup();
    api.addCosTask.mockResolvedValue({ success: true });
    render(<TaskAddForm providers={[{
      id: 'opencode-ollama', name: 'OpenCode Ollama', enabled: true, type: 'tui',
      command: 'opencode', ollamaBacked: true, models: ['qwen3:8b'],
    }]} apps={[]} onTaskAdded={vi.fn()} />);

    await user.type(screen.getByPlaceholderText('Task description *'), 'Implement the change');
    await user.selectOptions(screen.getByLabelText('AI provider'), 'opencode-ollama');
    await user.selectOptions(screen.getByLabelText('Thinking effort'), 'high');
    await user.selectOptions(screen.getByLabelText('Thinking'), 'false');
    await user.type(screen.getByLabelText('Temperature'), '0.25');
    await user.click(screen.getByRole('button', { name: /^Add$/ }));

    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    expect(api.addCosTask.mock.calls.at(-1)[0]).toMatchObject({
      provider: 'opencode-ollama', effort: 'high', thinking: false, temperature: 0.25,
    });
  });

  it('queues plan-and-file mode without implementation delivery controls', async () => {
    const user = userEvent.setup();
    api.addCosTask.mockResolvedValue({ success: true });
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);

    await user.type(screen.getByPlaceholderText('Task description *'), 'Add export filtering');
    await waitFor(() => expect(planOnlyToggle()).toBeInTheDocument());
    await user.click(planOnlyToggle());

    expect(planOnlyToggle()).toBeChecked();
    expect(screen.queryByTitle(/isolated git worktree/i)).toBeNull();
    expect(screen.queryByTitle(/Open a pull request/i)).toBeNull();
    expect(screen.queryByText('Simplify')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Plan & File Issue' }));
    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    expect(api.addCosTask.mock.calls.at(-1)[0]).toMatchObject({
      planOnly: true,
      slashdoCommand: 'plan-task',
      slashdoArgs: '--yes',
      useWorktree: false,
      openPR: false,
      simplify: false,
      worktreeChangesExpected: false,
      createJiraTicket: false,
    });

    await user.click(planOnlyToggle());
    await waitFor(() => {
      expect(planOnlyToggle()).not.toBeChecked();
      expect(worktreeToggle()).toBeChecked();
      expect(openPrToggle()).toBeChecked();
    });
  });

  it('defaults a forked app plan to upstream and permits an explicit origin target', async () => {
    const user = userEvent.setup();
    api.addCosTask.mockResolvedValue({ success: true });
    api.getAppRepositorySources.mockResolvedValue({
      issueTargets: {
        default: 'upstream',
        canChoose: true,
        origin: { fullName: 'example-owner/example-app' },
        upstream: { fullName: 'example-org/example-app' },
      },
    });
    render(<TaskAddForm
      providers={[]}
      apps={[{ id: 'example-app', name: 'Example App', repoPath: '/example/app' }]}
      defaultApp="example-app"
      onTaskAdded={vi.fn()}
    />);

    await user.type(screen.getByPlaceholderText('Task description *'), 'Plan a feature');
    await user.click(await screen.findByLabelText(/Plan & file issue/i));
    const target = await screen.findByLabelText('File issue on');
    expect(target).toHaveValue('upstream');
    expect(target).toHaveTextContent('Upstream · example-org/example-app');
    await user.selectOptions(target, 'origin');
    await user.click(screen.getByRole('button', { name: 'Plan & File Issue' }));

    await waitFor(() => expect(api.addCosTask).toHaveBeenCalledWith(
      expect.objectContaining({ planOnly: true, issueTarget: 'origin' }),
      { silent: true },
    ));
  });

  it('offers and submits the non-worktree completion choice', async () => {
    const user = userEvent.setup();
    api.addCosTask.mockResolvedValue({ success: true });
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);

    await user.click(worktreeToggle());
    expect(screen.getByLabelText('When done')).toHaveValue('leave-uncommitted');
    await user.selectOptions(screen.getByLabelText('When done'), 'commit-push');
    await user.type(screen.getByPlaceholderText('Task description *'), 'Update default branch');
    await user.click(screen.getByRole('button', { name: /^Add$/ }));

    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    expect(api.addCosTask.mock.calls.at(-1)[0]).toMatchObject({ useWorktree: false, whenDone: 'commit-push' });
  });

  it.each([
    ['PLAN.md', 'plan', 'plan'],
    ['JIRA', 'jira', 'jira'],
    ['auto-resolved JIRA', 'auto', 'jira'],
  ])('does not offer plan-and-file mode for %s apps', async (_label, workTracker, resolvedTracker) => {
    api.getAppWorkTracker.mockResolvedValue({ resolved: resolvedTracker });
    render(
      <TaskAddForm
        providers={[]}
        apps={[{
          id: 'tracker-app',
          name: 'Tracker App',
          repoPath: 'example.com/repo',
          workTracker,
        }]}
        defaultApp="tracker-app"
        onTaskAdded={vi.fn()}
      />
    );

    await waitFor(() => expect(screen.getByText(/Plan & file issue is available for GitHub or GitLab/i)).toBeInTheDocument());
    expect(screen.queryByLabelText(/Plan & file issue/i)).toBeNull();
  });
});
