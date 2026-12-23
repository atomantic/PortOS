import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import TaskAddForm from './TaskAddForm';
import { __resetToolUseModelIdsCache } from '../../hooks/useToolUseModelIds.js';
import { findEnabledByLabelText } from '../../test/enabledBarrier.js';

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

// #6306: a Codex task must not be queued against a model the signed-in ChatGPT
// account cannot run — and a cold/failed catalog must not empty the dropdown.
describe('TaskAddForm Codex model catalog', () => {
  const SHIPPED = ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.4'];
  const codexProvider = (codexModelCatalog) => ({
    id: 'codex',
    name: 'Codex CLI',
    type: 'cli',
    command: 'codex',
    enabled: true,
    models: SHIPPED,
    codexModelCatalog,
  });

  const renderWithCodex = async (catalog) => {
    const user = userEvent.setup();
    render(
      <TaskAddForm
        providers={[codexProvider(catalog)]}
        apps={[{ id: 'example-app', name: 'Example App', repoPath: 'example.com/repo' }]}
        defaultApp="example-app"
        onTaskAdded={vi.fn()}
      />
    );
    await findEnabledByLabelText('AI provider');
    await user.selectOptions(screen.getByLabelText('AI provider'), 'codex');
    return user;
  };

  const modelValues = () =>
    Array.from(screen.getByLabelText('AI model').querySelectorAll('option'))
      .map((option) => option.value)
      .filter(Boolean);

  beforeEach(() => {
    vi.clearAllMocks();
    api.getCosPopularTemplates.mockResolvedValue({ templates: [] });
    api.getCodeReviewDefaults.mockResolvedValue(null);
    api.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    api.getProviders.mockResolvedValue({ providers: [] });
    api.getAppWorkTracker.mockResolvedValue({ resolved: 'github' });
    api.getAppRepositorySources.mockResolvedValue({
      issueTargets: { default: 'origin', canChoose: false, origin: { fullName: 'example-org/example-app' }, upstream: { fullName: 'example-org/example-app' } },
    });
    api.applyCosTaskTemplate.mockResolvedValue({ success: true });
    api.getOrchestrationProfiles.mockResolvedValue({ profiles: [] });
    apiSystem.getAssignableInstances.mockResolvedValue({ instances: [] });
  });

  it('offers the signed-in account catalog, and never fetches one from a render', async () => {
    await renderWithCodex({ models: [{ id: 'gpt-5.4' }, { id: 'gpt-5.4-mini' }], fetchedAt: 1, error: null });

    expect(modelValues()).toEqual(['gpt-5.4', 'gpt-5.4-mini']);
    expect(screen.getByText(/signed-in ChatGPT account can run/i)).toBeInTheDocument();
    // Rendering a picker must not be what starts `codex app-server`.
    expect(api.getCodexModels).not.toHaveBeenCalled();
  });

  it('keeps the shipped list, and says so, when the catalog failed to load', async () => {
    await renderWithCodex({ models: null, fetchedAt: null, error: { code: 'protocol', message: 'boom' } });

    expect(modelValues()).toEqual(['gpt-5.4', 'gpt-5.6-sol', 'gpt-6-astra']);
    expect(screen.getByText(/bundled list/i)).toBeInTheDocument();
  });

  it('explains a successfully-read empty catalog instead of rendering a blank control', async () => {
    await renderWithCodex({ models: [], fetchedAt: 1, error: null });

    expect(screen.queryByLabelText('AI model')).not.toBeInTheDocument();
    expect(screen.getByText(/exposes no models/i)).toBeInTheDocument();
  });
});

describe('TaskAddForm sole model auto-select', () => {
  const grok = {
    id: 'grok-cli',
    name: 'Grok',
    enabled: true,
    type: 'cli',
    command: 'grok',
    models: ['grok-configured-default', 'grok-4.6'],
    defaultModel: 'grok-4.6',
  };
  const multi = {
    id: 'claude',
    name: 'Claude Code',
    enabled: true,
    type: 'cli',
    command: 'claude',
    models: ['claude-opus-4-6', 'claude-sonnet-4-6'],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    api.getCosPopularTemplates.mockResolvedValue({ templates: [] });
    api.getCodeReviewDefaults.mockResolvedValue(null);
    api.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    api.getProviders.mockResolvedValue({ providers: [] });
    api.getAppWorkTracker.mockResolvedValue({ resolved: 'github' });
    api.getAppRepositorySources.mockResolvedValue({
      issueTargets: { default: 'origin', canChoose: false, origin: { fullName: 'example-org/example-app' }, upstream: { fullName: 'example-org/example-app' } },
    });
    api.getOrchestrationProfiles.mockResolvedValue({ profiles: [] });
    apiSystem.getAssignableInstances.mockResolvedValue({ instances: [] });
    api.addCosTask.mockResolvedValue({ success: true });
  });

  it('selects grok-4.6 when it is the only real model option', async () => {
    const user = userEvent.setup();
    render(<TaskAddForm providers={[grok]} apps={[]} onTaskAdded={vi.fn()} />);

    await user.selectOptions(screen.getByLabelText('AI provider'), 'grok-cli');
    const model = screen.getByLabelText('AI model');
    expect(model).toHaveValue('grok-4.6');
    expect(Array.from(model.querySelectorAll('option')).map((option) => option.value)).toEqual(['grok-4.6']);

    await user.type(screen.getByPlaceholderText('Task description *'), 'Ship the change');
    await user.click(screen.getByRole('button', { name: /^Add$/ }));
    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    expect(api.addCosTask.mock.calls.at(-1)[0]).toMatchObject({
      provider: 'grok-cli',
      model: 'grok-4.6',
    });
  });

  it('leaves the model unset when the provider lists more than one option', async () => {
    const user = userEvent.setup();
    render(<TaskAddForm providers={[multi]} apps={[]} onTaskAdded={vi.fn()} />);

    await user.selectOptions(screen.getByLabelText('AI provider'), 'claude');
    const model = screen.getByLabelText('AI model');
    expect(model).toHaveValue('');
    expect(Array.from(model.querySelectorAll('option')).map((option) => option.value)).toEqual([
      '',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
    ]);
  });

  it('clears an auto-selected model when switching to a multi-model provider', async () => {
    const user = userEvent.setup();
    render(<TaskAddForm providers={[grok, multi]} apps={[]} onTaskAdded={vi.fn()} />);

    await user.selectOptions(screen.getByLabelText('AI provider'), 'grok-cli');
    expect(screen.getByLabelText('AI model')).toHaveValue('grok-4.6');

    await user.selectOptions(screen.getByLabelText('AI provider'), 'claude');
    expect(screen.getByLabelText('AI model')).toHaveValue('');
  });
});

describe('TaskAddForm layout ordering', () => {
  it('renders screenshot and attach buttons next to the task description input', async () => {
    render(<TaskAddForm providers={[]} apps={[{ id: 'portos', name: 'PortOS' }]} onTaskAdded={vi.fn()} />);
    await act(async () => {});

    const desc = screen.getByPlaceholderText('Task description *');
    const screenshotBtn = screen.getByLabelText('Attach screenshots');
    const attachBtn = screen.getByLabelText('Attach files');

    expect(screenshotBtn).toBeInTheDocument();
    expect(attachBtn).toBeInTheDocument();

    // Verify screenshot and attach buttons sit in the same row/container as the description textarea
    const descRow = desc.closest('div.flex-col');
    expect(descRow).toBeInTheDocument();
    expect(descRow.contains(screenshotBtn)).toBe(true);
    expect(descRow.contains(attachBtn)).toBe(true);
  });

  it('places execution method and provider selector just under the description textarea, before app and options', async () => {
    render(
      <TaskAddForm
        providers={[{ id: 'anthropic', name: 'Anthropic', enabled: true, models: ['claude-3-5-sonnet'] }]}
        apps={[{ id: 'portos', name: 'PortOS' }]}
        onTaskAdded={vi.fn()}
      />
    );
    await act(async () => {});

    const desc = screen.getByPlaceholderText('Task description *');
    const directBtn = screen.getByRole('button', { name: 'Direct' });
    const providerSelect = screen.getByLabelText('AI provider');
    const appSelect = screen.getByLabelText('Target application');

    // Verify strict DOM ordering: description -> Execution method -> Provider selector -> App context
    expect(desc.compareDocumentPosition(directBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(directBtn.compareDocumentPosition(providerSelect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(providerSelect.compareDocumentPosition(appSelect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders upload controls in compact mode when expanded', async () => {
    render(<TaskAddForm providers={[]} apps={[{ id: 'portos', name: 'PortOS' }]} onTaskAdded={vi.fn()} compact />);
    await act(async () => {});
    await userEvent.click(screen.getByRole('button', { name: 'More options' }));

    expect(screen.getByLabelText('Attach screenshots')).toBeInTheDocument();
    expect(screen.getByLabelText('Attach files')).toBeInTheDocument();
  });

  it('renders an Add button at the bottom next to queue position selector in queueFirst mode when expanded', async () => {
    const user = userEvent.setup();
    api.addCosTask.mockResolvedValue({ id: 'bottom-task' });
    render(<TaskAddForm queueFirst providers={[]} apps={[{ id: 'portos', name: 'PortOS' }]} onTaskAdded={vi.fn()} />);
    await act(async () => {});

    await user.type(screen.getByRole('textbox', { name: /Task description/ }), 'Test task from bottom button');
    await user.click(screen.getByRole('button', { name: 'Task configuration' }));

    const queueLabel = screen.getByText('Queue:');
    expect(queueLabel).toBeInTheDocument();

    const bottomContainer = queueLabel.closest('div.flex-wrap');
    expect(bottomContainer).toBeInTheDocument();

    const bottomAddButton = within(bottomContainer).getByRole('button', { name: 'Add' });
    expect(bottomAddButton).toBeInTheDocument();

    await user.click(bottomAddButton);
    expect(api.addCosTask).toHaveBeenCalledWith(expect.objectContaining({ description: 'Test task from bottom button' }), { silent: true });
  });
});


// A CoS task's `provider` accepts either provider-reference grammar
// (`providerRefSchema`), so the preset-first picker's "Custom combination…"
// flow can legitimately put a COMPOSITE id in this field. A composite is never
// in the preset list, so the "pinned provider is no longer selectable" reset
// has to exempt it or the selection is wiped the render after it is made.
describe('TaskAddForm composite provider pins', () => {
  const COMPOSITE = 'claude.tui@ollama';
  const preset = { id: 'claude', name: 'Claude Code', enabled: true, type: 'cli', command: 'claude', models: ['claude-opus-4-6'] };

  beforeEach(() => {
    vi.clearAllMocks();
    api.getCodeReviewDefaults.mockResolvedValue(null);
    api.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    api.getProviders.mockResolvedValue({ providers: [] });
    api.getAppWorkTracker.mockResolvedValue({ resolved: 'github' });
    api.getOrchestrationProfiles.mockResolvedValue({ profiles: [] });
    apiSystem.getAssignableInstances.mockResolvedValue({ instances: [] });
    api.applyCosTaskTemplate.mockResolvedValue({ success: true });
    api.addCosTask.mockResolvedValue({ success: true });
    api.getProviderCatalog.mockResolvedValue({ harnesses: [], services: [], bootstraps: [], presets: [] });
  });

  const queueWithTemplateProvider = async (provider) => {
    const user = userEvent.setup();
    api.getCosPopularTemplates.mockResolvedValue({
      templates: [{ id: 'user-pin', name: 'Pinned Template', description: 'Do the thing', isBuiltin: false, provider }],
    });
    render(<TaskAddForm providers={[preset]} apps={[]} onTaskAdded={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Quick Templates')).toBeInTheDocument());
    await user.click(screen.getByText('Quick Templates'));
    await user.click(screen.getByText('Pinned Template'));
    await waitFor(() => expect(api.applyCosTaskTemplate).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: /^Add$/ }));
    await waitFor(() => expect(api.addCosTask).toHaveBeenCalled());
    return api.addCosTask.mock.calls.at(-1)[0];
  };

  it('keeps a composite pin the preset list cannot name', async () => {
    expect(await queueWithTemplateProvider(COMPOSITE)).toMatchObject({ provider: COMPOSITE });
  });

  it('still clears a PRESET pin that is no longer selectable', async () => {
    expect(await queueWithTemplateProvider('retired-preset')).not.toMatchObject({ provider: 'retired-preset' });
  });
});

// #7588: the main picker skipped `highlightToolUse`, so a task queued onto a
// local model that can't call tools got no marker and no warning — the failure
// is silent, since the agent narrates instead of writing anything.
describe('TaskAddForm tool-use warning', () => {
  const WARNING = /recognized tool-calling model/i;
  const ollamaProvider = {
    id: 'opencode-ollama', name: 'OpenCode Ollama', enabled: true, type: 'tui',
    command: 'opencode', ollamaBacked: true, models: ['gemma2:9b', 'qwen3.6:35b'],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    __resetToolUseModelIdsCache();
    api.getCosPopularTemplates.mockResolvedValue({ templates: [] });
    api.getCodeReviewDefaults.mockResolvedValue(null);
    api.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    api.getProviders.mockResolvedValue({ providers: [] });
    api.getAppWorkTracker.mockResolvedValue({ resolved: 'github' });
    api.getOrchestrationProfiles.mockResolvedValue({ profiles: [] });
    apiSystem.getAssignableInstances.mockResolvedValue({ instances: [] });
    apiLocalLlm.getToolUseModels.mockResolvedValue({ models: [] });
  });

  it('warns when pinned to a local model with no known tool use', async () => {
    const user = userEvent.setup();
    render(<TaskAddForm providers={[ollamaProvider]} apps={[]} onTaskAdded={vi.fn()} />);

    await user.selectOptions(screen.getByLabelText('AI provider'), 'opencode-ollama');
    await user.selectOptions(screen.getByLabelText('AI model'), 'gemma2:9b');

    expect(await screen.findByText(WARNING)).toBeInTheDocument();
  });

  it('does not warn when pinned to a tool-capable local model', async () => {
    const user = userEvent.setup();
    render(<TaskAddForm providers={[ollamaProvider]} apps={[]} onTaskAdded={vi.fn()} />);

    await user.selectOptions(screen.getByLabelText('AI provider'), 'opencode-ollama');
    await user.selectOptions(screen.getByLabelText('AI model'), 'qwen3.6:35b');

    await waitFor(() => expect(apiLocalLlm.getToolUseModels).toHaveBeenCalled());
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
  });
});

describe('TaskAddForm target application persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    api.getCosPopularTemplates.mockResolvedValue({ templates: [] });
    api.getCodeReviewDefaults.mockResolvedValue(null);
    api.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    api.getProviders.mockResolvedValue({ providers: [] });
    api.getAppWorkTracker.mockResolvedValue({ resolved: 'github' });
    api.getOrchestrationProfiles.mockResolvedValue({ profiles: [] });
    apiSystem.getAssignableInstances.mockResolvedValue({ instances: [] });
    apiLocalLlm.getToolUseModels.mockResolvedValue({ models: [] });
  });

  it('restores the last used target application from storage when initialized', async () => {
    localStorage.setItem('portos-cos-last-target-app', 'custom-app');
    const apps = [{ id: 'custom-app', name: 'Custom App' }, { id: 'other-app', name: 'Other App' }];
    render(<TaskAddForm providers={[]} apps={apps} onTaskAdded={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByLabelText('Target application')).toHaveValue('custom-app');
    });
  });

  it('updates storage when the user selects a different target application', async () => {
    const user = userEvent.setup();
    const apps = [{ id: 'app-a', name: 'App A' }, { id: 'app-b', name: 'App B' }];
    render(<TaskAddForm providers={[]} apps={apps} onTaskAdded={vi.fn()} />);

    await user.selectOptions(screen.getByLabelText('Target application'), 'app-b');
    expect(localStorage.getItem('portos-cos-last-target-app')).toBe('app-b');
  });

  it('updates storage when submitting a task for a target app', async () => {
    api.addCosTask.mockResolvedValue({ id: 'task-1' });
    const user = userEvent.setup();
    const apps = [{ id: 'app-a', name: 'App A' }, { id: 'app-b', name: 'App B' }];
    render(<TaskAddForm providers={[]} apps={apps} onTaskAdded={vi.fn()} />);

    await user.selectOptions(screen.getByLabelText('Target application'), 'app-b');
    await user.type(screen.getByRole('textbox', { name: /Task description/ }), 'New task for app B');
    await user.click(screen.getByRole('button', { name: 'Add' }));

    expect(api.addCosTask).toHaveBeenCalledWith(expect.objectContaining({ app: 'app-b' }), { silent: true });
    expect(localStorage.getItem('portos-cos-last-target-app')).toBe('app-b');
  });

  it('updates storage when applying a template that specifies an app', async () => {
    api.getCosPopularTemplates.mockResolvedValue({
      templates: [{ id: 'tmpl-1', name: 'App B Template', description: 'Do B stuff', app: 'app-b', isBuiltin: false }],
    });
    const user = userEvent.setup();
    const apps = [{ id: 'app-a', name: 'App A' }, { id: 'app-b', name: 'App B' }];
    render(<TaskAddForm providers={[]} apps={apps} onTaskAdded={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('Quick Templates')).toBeInTheDocument());
    await user.click(screen.getByText('Quick Templates'));

    const templateBtn = await screen.findByRole('button', { name: 'App B Template' });
    await user.click(templateBtn);

    expect(screen.getByLabelText('Target application')).toHaveValue('app-b');
    expect(localStorage.getItem('portos-cos-last-target-app')).toBe('app-b');
  });
});
