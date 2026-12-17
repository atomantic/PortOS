import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import TaskAddForm from './TaskAddForm';

const api = vi.hoisted(() => ({
  getCosPopularTemplates: vi.fn(),
  getCodeReviewDefaults: vi.fn(),
  // Back the reviewer table's Model column (useReviewerModelOptions).
  getLocalLlmStatus: vi.fn(),
  getProviders: vi.fn(),
  getAppWorkTracker: vi.fn(),
  getAppRepositorySources: vi.fn(),
  applyCosTaskTemplate: vi.fn(),
  createCosTaskTemplate: vi.fn(),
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
  createCosTaskTemplate: api.createCosTaskTemplate,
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

// The first describe of the original single-file suite seeded these defaults and
// every later describe inherited them (vi.clearAllMocks keeps implementations), so
// each split file seeds them itself.
beforeEach(() => {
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

const worktreeToggle = () => screen.getByTitle(/isolated git worktree/i).closest('label').querySelector('input');
const openPrToggle = () => screen.getByTitle(/Open a pull request/i).closest('label').querySelector('input');
const planOnlyToggle = () => screen.getByLabelText(/Plan & file issue/i);

// A slashdo quick-template carries the run shape its workflow implies (#3089).
// `settings` keys are tri-state: absent means "leave the toggle alone", `false`
// means "turn it off" — collapsing the two would make a plain user template
// silently clear toggles it never meant to touch.
describe('TaskAddForm quick templates', () => {
  const openTemplates = async (user) => {
    await waitFor(() => expect(screen.getByText('Quick Templates')).toBeInTheDocument());
    await user.click(screen.getByText('Quick Templates'));
  };
  const renderForm = () => render(
    <TaskAddForm
      providers={[]}
      apps={[{ id: 'example-app', name: 'Example App', repoPath: 'example.com/repo', workTracker: 'github', defaultOpenPR: true, defaultUseWorktree: true }]}
      defaultApp="example-app"
      onTaskAdded={vi.fn()}
    />
  );

  beforeEach(() => {
    vi.clearAllMocks();
    api.getCodeReviewDefaults.mockResolvedValue(null);
    api.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    api.getProviders.mockResolvedValue({ providers: [] });
    api.getAppWorkTracker.mockResolvedValue({ resolved: 'github' });
    api.applyCosTaskTemplate.mockResolvedValue({ success: true });
  });

  it('applies a slashdo template settings block to the run-shape toggles', async () => {
    const user = userEvent.setup();
    api.getCosPopularTemplates.mockResolvedValue({
      templates: [{
        id: 'builtin-do-plan-task',
        name: 'Plan a Task',
        icon: '📋',
        slashdoCommand: 'plan-task',
        description: 'Investigate and file an issue for: ',
        settings: { useWorktree: false, openPR: false, simplify: false },
        isBuiltin: true
      }]
    });

    renderForm();
    await openTemplates(user);

    // The app defaults turned the worktree on; plan-only hides implementation
    // delivery controls rather than leaving an unchecked worktree control.
    expect(worktreeToggle()).toBeChecked();
    await user.click(screen.getByText('Plan a Task'));

    await waitFor(() => expect(planOnlyToggle()).toBeChecked());
    expect(screen.queryByTitle(/isolated git worktree/i)).toBeNull();
    expect(screen.getByPlaceholderText('Task description *')).toHaveValue('Investigate and file an issue for: ');
    expect(api.applyCosTaskTemplate).toHaveBeenCalledWith('builtin-do-plan-task', { silent: true });
  });

  it('leaves the toggles as-is for a template with no settings block', async () => {
    const user = userEvent.setup();
    api.getCosPopularTemplates.mockResolvedValue({
      templates: [{ id: 'user-abc', name: 'My Template', description: 'Do the thing', isBuiltin: false }]
    });

    renderForm();
    await openTemplates(user);

    expect(worktreeToggle()).toBeChecked();
    await user.click(screen.getByText('My Template'));

    await waitFor(() => expect(screen.getByPlaceholderText('Task description *')).toHaveValue('Do the thing'));
    expect(worktreeToggle()).toBeChecked();
    // A template that pins no app must not clear the one already selected —
    // clearing it also silently reset the app's worktree/PR defaults.
    expect(screen.getByLabelText(/target application/i)).toHaveValue('example-app');
  });

  it('renders independently actionable apply and delete buttons for a custom template', async () => {
    const user = userEvent.setup();
    api.getCosPopularTemplates.mockResolvedValue({
      templates: [{ id: 'user-abc', name: 'My Template', description: 'Do the thing', isBuiltin: false }],
    });
    api.deleteCosTaskTemplate.mockResolvedValue({ success: true });
    renderForm();
    await openTemplates(user);

    const apply = screen.getByRole('button', { name: 'My Template' });
    const remove = screen.getByRole('button', { name: 'Delete template My Template' });
    expect(apply.tagName).toBe('BUTTON');
    expect(apply).toHaveAttribute('type', 'button');
    expect(remove.tagName).toBe('BUTTON');
    expect(remove).toHaveAttribute('type', 'button');
    expect(apply.parentElement).toBe(remove.parentElement);
    expect(apply.parentElement).not.toHaveAttribute('role');

    await user.click(remove);
    expect(api.deleteCosTaskTemplate).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(apply).not.toBeInTheDocument());
    expect(api.deleteCosTaskTemplate).toHaveBeenCalledWith('user-abc', { silent: true });
    expect(api.applyCosTaskTemplate).not.toHaveBeenCalled();
  });

  it('focuses the template name and creates one template on a rapid double submit', async () => {
    const user = userEvent.setup();
    api.getCosPopularTemplates.mockResolvedValue({ templates: [] });
    let resolveCreate;
    api.createCosTaskTemplate.mockReturnValue(new Promise((resolve) => { resolveCreate = resolve; }));
    renderForm();
    await user.type(screen.getByPlaceholderText('Task description *'), 'Example task');
    await user.click(screen.getByRole('button', { name: /Save Template/ }));

    const name = screen.getByRole('textbox', { name: 'Template name' });
    expect(name).toHaveFocus();

    // Both presses land before React re-renders, so only a synchronous lock stops the second.
    act(() => {
      fireEvent.keyDown(name, { key: 'Enter' });
      fireEvent.keyDown(name, { key: 'Enter' });
    });
    expect(api.createCosTaskTemplate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();

    await act(async () => resolveCreate({ success: true }));
    expect(screen.queryByRole('textbox', { name: 'Template name' })).toBeNull();
  });

  it('remembers a collapsed section across queue-first task forms', async () => {
    const user = userEvent.setup();
    api.getCosPopularTemplates.mockResolvedValue({
      templates: [{ id: 'user-abc', name: 'My Template', description: 'Do the thing', isBuiltin: false }],
    });

    const formProps = {
      queueFirst: true,
      providers: [],
      apps: [],
      onTaskAdded: vi.fn(),
    };
    const { unmount } = render(<TaskAddForm {...formProps} />);
    const firstToggle = await screen.findByRole('button', { name: /Quick Templates/ });
    expect(firstToggle).toHaveAttribute('aria-expanded', 'true');

    await user.click(firstToggle);
    await waitFor(() => expect(firstToggle).toHaveAttribute('aria-expanded', 'false'));
    await waitFor(() => expect(localStorage.getItem('portos-cos-quick-templates-expanded')).toBe('false'));
    expect(screen.queryByText('My Template')).toBeNull();

    unmount();
    render(<TaskAddForm {...formProps} />);
    const secondToggle = await screen.findByRole('button', { name: /Quick Templates/ });
    expect(secondToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('My Template')).toBeNull();
  });

  it('keeps the local template application and warns when usage recording fails', async () => {
    const user = userEvent.setup();
    api.getCosPopularTemplates.mockResolvedValue({
      templates: [{ id: 'user-failed', name: 'Offline Template', description: 'Do the thing locally', isBuiltin: false }]
    });
    api.applyCosTaskTemplate.mockRejectedValue(new Error('Server unreachable'));

    renderForm();
    await openTemplates(user);
    await user.click(screen.getByText('Offline Template'));

    await waitFor(() => expect(api.applyCosTaskTemplate).toHaveBeenCalledWith('user-failed', { silent: true }));
    expect(screen.getByPlaceholderText('Task description *')).toHaveValue('Do the thing locally');
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      'Template applied locally, but usage could not be recorded'
    ));
    // Reported ONCE: `silent: true` keeps the shared API helper quiet, so the
    // component's warning is the only notice — no paired red error toast, and
    // no success claim about a write that did not happen.
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });
});

// #3651: the slashdo catalog's deliverable posture (`worktreeChangesExpected`,
// #3636) rides the quick-template `settings` block the same way the run-shape
// toggles do, so a `/do:review` queued from a template doesn't get scored
// `idle-no-changes` by the TUI reaper for its (correct) clean tree.
describe('TaskAddForm quick templates — deliverable posture', () => {
  // Mirrors WORKFLOW_REPORTS_NO_CODE / WORKFLOW_OWNS_ITS_OWN_GIT in
  // server/lib/slashdoCatalog.js, which taskTemplates.js copies verbatim.
  const REPORTS_NO_CODE = { useWorktree: false, openPR: false, simplify: false, worktreeChangesExpected: false };
  const OWNS_ITS_OWN_GIT = { useWorktree: false, openPR: false, simplify: false, worktreeChangesExpected: true };

  beforeEach(() => {
    vi.clearAllMocks();
    api.getCodeReviewDefaults.mockResolvedValue(null);
    api.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    api.getProviders.mockResolvedValue({ providers: [] });
    api.applyCosTaskTemplate.mockResolvedValue({ success: true });
    api.addCosTask.mockResolvedValue({ success: true });
    api.getCosPopularTemplates.mockResolvedValue({
      templates: [
        { id: 'builtin-do-review', name: 'Review Changes', icon: '🔍', slashdoCommand: 'review', description: 'Review the changes', settings: REPORTS_NO_CODE, isBuiltin: true },
        { id: 'builtin-do-release', name: 'Cut a Release', icon: '🚀', slashdoCommand: 'release', description: 'Cut a release', settings: OWNS_ITS_OWN_GIT, isBuiltin: true },
        { id: 'user-abc', name: 'My Template', description: 'Do the thing', isBuiltin: false }
      ]
    });
  });

  const queueFromTemplate = async (templateName) => {
    const user = userEvent.setup();
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Quick Templates')).toBeInTheDocument());
    await user.click(screen.getByText('Quick Templates'));
    await user.click(screen.getByText(templateName));
    await waitFor(() => expect(api.applyCosTaskTemplate).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: /^Add$/ }));
    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    return api.addCosTask.mock.calls.at(-1)[0];
  };

  it.each([
    ['Review Changes', false],
    ['Cut a Release', true]
  ])('carries %s posture into the create-task payload ⇒ worktreeChangesExpected %s', async (templateName, expected) => {
    const payload = await queueFromTemplate(templateName);
    expect(payload.worktreeChangesExpected).toBe(expected);
    expect(payload.slashdoCommand).toBe(templateName === 'Review Changes' ? 'review' : 'release');
  });

  it('omits the key entirely for a template that pins no posture', async () => {
    const payload = await queueFromTemplate('My Template');
    expect('worktreeChangesExpected' in payload).toBe(false);
  });

  // Unlike the three visible toggles, the posture is hidden state — so picking a
  // posture-pinning template and then a plain one must CLEAR it, not leave the
  // first template's deliverable riding along invisibly on the second.
  it('clears a previously applied posture when the next template pins none', async () => {
    const user = userEvent.setup();
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Quick Templates')).toBeInTheDocument());
    await user.click(screen.getByText('Quick Templates'));
    await user.click(screen.getByText('Cut a Release'));
    await waitFor(() => expect(api.applyCosTaskTemplate).toHaveBeenCalled());
    await user.click(screen.getByText('My Template'));
    await waitFor(() => expect(api.applyCosTaskTemplate).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole('button', { name: /^Add$/ }));
    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    expect('worktreeChangesExpected' in api.addCosTask.mock.calls.at(-1)[0]).toBe(false);
  });
});

// #4520: on a federated install the form offers "which machine runs this?".
describe('TaskAddForm federated instance picker (#4520)', () => {
  const PEER = 'peer-instance-id';

  beforeEach(() => {
    vi.clearAllMocks();
    api.getCosPopularTemplates.mockResolvedValue({ templates: [] });
    api.getCodeReviewDefaults.mockResolvedValue(null);
    api.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    api.getProviders.mockResolvedValue({ providers: [] });
    api.addCosTask.mockResolvedValue({ success: true });
  });

  it('is hidden on a single-instance install — there is nothing to choose', async () => {
    apiSystem.getAssignableInstances.mockResolvedValue({
      instances: [{ instanceId: 'self-instance-id', name: 'workstation', isSelf: true }],
    });
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);
    await waitFor(() => expect(apiSystem.getAssignableInstances).toHaveBeenCalled());
    expect(screen.queryByLabelText('Run on')).toBeNull();
  });

  it('sends the picked instance with the task, and omits it for "Any instance"', async () => {
    const user = userEvent.setup();
    apiSystem.getAssignableInstances.mockResolvedValue({
      instances: [
        { instanceId: 'self-instance-id', name: 'workstation', isSelf: true },
        { instanceId: PEER, name: 'render-box', isSelf: false },
      ],
    });
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText('Run on')).toBeInTheDocument());

    await user.type(screen.getByPlaceholderText('Task description *'), 'Render the shot');
    await user.click(screen.getByRole('button', { name: /^Add$/ }));
    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    expect(api.addCosTask.mock.calls[0][0].targetInstanceId).toBeUndefined();

    await user.selectOptions(screen.getByLabelText('Run on'), PEER);
    await user.type(screen.getByPlaceholderText('Task description *'), 'Render the other shot');
    await user.click(screen.getByRole('button', { name: /^Add$/ }));
    await waitFor(() => expect(api.addCosTask).toHaveBeenCalledTimes(2));
    expect(api.addCosTask.mock.calls[1][0].targetInstanceId).toBe(PEER);
  });

  it('names the picked instance in the execution summary, not its raw id', async () => {
    const user = userEvent.setup();
    apiSystem.getAssignableInstances.mockResolvedValue({
      instances: [
        { instanceId: 'self-instance-id', name: 'workstation', isSelf: true },
        { instanceId: PEER, name: 'render-box', isSelf: false },
      ],
    });
    render(<TaskAddForm queueFirst providers={[]} apps={[]} onTaskAdded={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Task configuration' }));
    await user.selectOptions(await screen.findByLabelText('Run on'), PEER);
    expect(screen.getByLabelText('Task execution summary')).toHaveTextContent('Instance: render-box');
    expect(screen.getByLabelText('Task execution summary')).not.toHaveTextContent(PEER);
  });

  it('says so when the instance list fails to load, and Retry restores the picker', async () => {
    const user = userEvent.setup();
    apiSystem.getAssignableInstances.mockRejectedValueOnce(new Error('offline'));
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load the instance list/);
    expect(screen.queryByLabelText('Run on')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();

    apiSystem.getAssignableInstances.mockResolvedValueOnce({
      instances: [
        { instanceId: 'self-instance-id', name: 'workstation', isSelf: true },
        { instanceId: PEER, name: 'render-box', isSelf: false },
      ],
    });
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Run on')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows no error after a Retry that finds a single instance', async () => {
    const user = userEvent.setup();
    apiSystem.getAssignableInstances.mockRejectedValueOnce(new Error('offline'));
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    apiSystem.getAssignableInstances.mockResolvedValueOnce({
      instances: [{ instanceId: 'self-instance-id', name: 'workstation', isSelf: true }],
    });
    await user.click(retry);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.queryByLabelText('Run on')).toBeNull();
  });
});

// Worktree + Open PR ride ON by default so a queued task lands on a
// branch behind a PR unless the user (or the app record) opts out.
describe('TaskAddForm worktree/PR defaults', () => {

  beforeEach(() => {
    vi.clearAllMocks();
    api.getCosPopularTemplates.mockResolvedValue({ templates: [] });
    api.getCodeReviewDefaults.mockResolvedValue(null);
    api.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    api.getProviders.mockResolvedValue({ providers: [] });
    api.applyCosTaskTemplate.mockResolvedValue({ success: true });
    apiSystem.getAssignableInstances.mockResolvedValue({ instances: [] });
    api.addCosTask.mockResolvedValue({ success: true });
  });

  it('checks both toggles when no app pins a default, and submits them', async () => {
    const user = userEvent.setup();
    render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);

    await waitFor(() => expect(worktreeToggle()).toBeChecked());
    expect(openPrToggle()).toBeChecked();

    await user.type(screen.getByPlaceholderText('Task description *'), 'Ship the change');
    await user.click(screen.getByRole('button', { name: /^Add$/ }));
    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    expect(api.addCosTask.mock.calls[0][0]).toMatchObject({ useWorktree: true, openPR: true });
  });

  it('honors an app that explicitly opts out of both', async () => {
    render(
      <TaskAddForm
        providers={[]}
        apps={[{ id: 'example-app', name: 'Example App', repoPath: 'example.com/repo', defaultUseWorktree: false, defaultOpenPR: false }]}
        defaultApp="example-app"
        onTaskAdded={vi.fn()}
      />
    );

    await waitFor(() => expect(worktreeToggle()).not.toBeChecked());
    expect(openPrToggle()).not.toBeChecked();
  });

  it('leaves the PR off for an app that pins only defaultUseWorktree:false', async () => {
    render(
      <TaskAddForm
        providers={[]}
        apps={[{ id: 'example-app', name: 'Example App', repoPath: 'example.com/repo', defaultUseWorktree: false }]}
        defaultApp="example-app"
        onTaskAdded={vi.fn()}
      />
    );

    await waitFor(() => expect(screen.getByPlaceholderText('Task description *')).toBeInTheDocument());
    expect(worktreeToggle()).not.toBeChecked();
    expect(openPrToggle()).not.toBeChecked();
  });

  describe('description auto-sizing textarea', () => {
    it('renders task description as an auto-sizing textarea in full mode', async () => {
      render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} />);
      await act(async () => {});
      const fullDesc = screen.getByPlaceholderText('Task description *');
      expect(fullDesc.tagName).toBe('TEXTAREA');
      expect(fullDesc).toHaveClass('resize-none');
      expect(fullDesc).toHaveClass('break-words');
    });

    it('renders task description as an auto-sizing textarea in compact mode', async () => {
      render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={vi.fn()} compact />);
      await act(async () => {});
      const compactDesc = screen.getByPlaceholderText('Task description *');
      expect(compactDesc.tagName).toBe('TEXTAREA');
      expect(compactDesc).toHaveClass('resize-none');
      expect(compactDesc).toHaveClass('break-words');
    });

    it('submits on Enter without shiftKey, and preserves newlines when typing multi-line description', async () => {
      const user = userEvent.setup();
      const onTaskAdded = vi.fn();
      api.addCosTask.mockResolvedValue({ id: 'task-1', description: 'Line 1\nLine 2', status: 'pending', metadata: {} });

      render(<TaskAddForm providers={[]} apps={[]} onTaskAdded={onTaskAdded} />);
      await act(async () => {});
      const desc = screen.getByPlaceholderText('Task description *');

      // Type multi-line text using Shift+Enter
      await user.type(desc, 'Line 1{Shift>}{Enter}{/Shift}Line 2');
      expect(desc).toHaveValue('Line 1\nLine 2');

      // Press Enter to submit
      await user.type(desc, '{Enter}');
      await waitFor(() => expect(api.addCosTask).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'Line 1\nLine 2' }),
        expect.anything()
      ));
    });
  });

  describe('orchestration mode and profile picker', () => {
    it('switches to orchestrated mode and passes orchestration profile on submit', async () => {
      const user = userEvent.setup();
      const onTaskAdded = vi.fn();
      api.getOrchestrationProfiles.mockResolvedValue({
        profiles: [
          {
            id: 'heavy-planner',
            name: 'Heavy Planner',
            profile: {
              architect: { provider: 'anthropic', model: 'claude-3-opus', effort: 'high' },
              implementer: { provider: 'anthropic', model: 'claude-3-5-sonnet', effort: 'medium' },
            },
          },
        ],
      });
      api.addCosTask.mockResolvedValue({ id: 'task-orch', description: 'Orchestrated task', status: 'pending', metadata: {} });

      render(
        <TaskAddForm
          providers={[
            { id: 'anthropic', name: 'Anthropic', enabled: true, models: ['claude-3-opus', 'claude-3-5-sonnet'] },
          ]}
          apps={[{ id: 'app-1', name: 'PortOS' }]}
          onTaskAdded={onTaskAdded}
        />
      );
      await act(async () => {});

      // Click "Orchestrated" mode button
      const orchBtn = screen.getByRole('button', { name: /Orchestrated/i });
      await user.click(orchBtn);

      // Select "Heavy Planner" profile
      const profileSelect = screen.getByLabelText(/Profile:/i);
      await user.selectOptions(profileSelect, 'heavy-planner');

      const desc = screen.getByPlaceholderText('Task description *');
      await user.type(desc, 'Orchestrated task');

      const submitBtn = screen.getByRole('button', { name: 'Add' });
      await user.click(submitBtn);

      await waitFor(() => {
        expect(api.addCosTask).toHaveBeenCalledWith(
          expect.objectContaining({
            description: 'Orchestrated task',
            orchestrationMode: 'orchestrated',
            orchestrationProfile: expect.objectContaining({
              architect: expect.objectContaining({ provider: 'anthropic', model: 'claude-3-opus', effort: 'high' }),
              implementer: expect.objectContaining({ provider: 'anthropic', model: 'claude-3-5-sonnet', effort: 'medium' }),
            }),
          }),
          expect.anything()
        );
      });
    });
  });
});
