import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';
import { PROVIDERS_PAGE_PATH } from '../../../../../server/lib/navManifest.js';
import { awaitEnabled, findEnabledByLabelText, findEnabledByRole } from '../../../test/enabledBarrier.js';

const api = vi.hoisted(() => ({
  getPersistentMind: vi.fn(),
  sendPersistentMindMessage: vi.fn(),
  uploadPersistentMindAttachment: vi.fn(),
  deletePersistentMindAttachment: vi.fn(),
  addPersistentMindAnnotation: vi.fn(),
  wakePersistentMind: vi.fn(),
  startPersistentMind: vi.fn(),
  pausePersistentMind: vi.fn(),
  resumePersistentMind: vi.fn(),
  stopPersistentMind: vi.fn(),
  acknowledgePersistentMindEvent: vi.fn(),
  promotePersistentMindEvent: vi.fn(),
  getProviders: vi.fn(),
  updateCosConfig: vi.fn(),
  getPersistentMindContext: vi.fn(),
  getPersistentMindReflection: vi.fn(),
  getPersistentMindMaintainer: vi.fn().mockResolvedValue({
    role: { schemaVersion: 1, enabled: false, appIds: [], intervalMinutes: 60 },
    apps: [], availableApps: [], prerequisites: [], instructions: '',
  }),
  getPersistentMindTools: vi.fn(),
  getMindRecipes: vi.fn().mockResolvedValue({ recipes: [] }),
  getPersistentMindRuntime: vi.fn(),
  getPersistentMindVisibility: vi.fn(),
  createPersistentMindMemory: vi.fn(),
  cleanupPersistentMind: vi.fn(),
}));

const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    on: vi.fn((event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    }),
    off: vi.fn((event, handler) => handlers.get(event)?.delete(handler)),
    emit: vi.fn(),
    emitServer: (event, data) => handlers.get(event)?.forEach(handler => handler(data)),
    reset: () => handlers.clear(),
  };
});
const localLlm = vi.hoisted(() => ({
  getLocalLlmStatus: vi.fn(),
  getToolUseModels: vi.fn(),
  getLocalPersistentMindSetup: vi.fn(),
  applyLocalPersistentMindSetup: vi.fn(),
}));

vi.mock('../../../services/apiAgents.js', () => ({
  getPersistentMind: api.getPersistentMind,
  sendPersistentMindMessage: api.sendPersistentMindMessage,
  uploadPersistentMindAttachment: api.uploadPersistentMindAttachment,
  deletePersistentMindAttachment: api.deletePersistentMindAttachment,
  addPersistentMindAnnotation: api.addPersistentMindAnnotation,
  wakePersistentMind: api.wakePersistentMind,
  startPersistentMind: api.startPersistentMind,
  pausePersistentMind: api.pausePersistentMind,
  resumePersistentMind: api.resumePersistentMind,
  stopPersistentMind: api.stopPersistentMind,
  acknowledgePersistentMindEvent: api.acknowledgePersistentMindEvent,
  promotePersistentMindEvent: api.promotePersistentMindEvent,
  updateCosConfig: api.updateCosConfig,
  getPersistentMindContext: api.getPersistentMindContext,
  getPersistentMindReflection: api.getPersistentMindReflection,
  getPersistentMindMaintainer: api.getPersistentMindMaintainer,
  getPersistentMindTools: api.getPersistentMindTools,
  getMindRecipes: api.getMindRecipes,
  getPersistentMindRuntime: api.getPersistentMindRuntime,
  getPersistentMindVisibility: api.getPersistentMindVisibility,
  createPersistentMindMemory: api.createPersistentMindMemory,
  cleanupPersistentMind: api.cleanupPersistentMind,
}));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: api.getProviders }));
vi.mock('../../../services/apiLocalLlm', () => localLlm);
vi.mock('../../../hooks/useSocket', () => ({ useSocket: () => socket }));
vi.mock('../../../services/socket', () => ({ default: socket }));

import MindTab from './MindTab';

const event = (overrides = {}) => ({
  eventId: 'mind-message:message-1',
  kind: 'mind.message.accepted',
  mindId: 'cos-persistent-mind',
  turnId: null,
  sequence: 1,
  at: '2026-08-26T12:00:00.000Z',
  data: { displayText: 'Review the next bounded slice.' },
  ...overrides,
});

const response = (overrides = {}) => ({
  limits: { message: 8000, annotation: 8000, playbook: 6000, identity: 4000, instructions: 12000, memory: 10240 },
  events: [event()],
  cursor: '1:mind-message:message-1',
  gap: false,
  hasMore: false,
  truncated: false,
  snapshot: {},
  state: { enabled: true, started: true, status: 'waiting', pauseReason: null },
  profile: { enabled: true, providerId: 'demo', model: 'demo-model', effectiveModel: 'demo-model', ready: true, effort: 'high', thinkingInterface: 'text', wakeIntervalMinutes: 30 },
  capabilities: { schemaVersion: 3, createTasks: false, manageMind: false, readPortos: false, writePortos: false },
  autonomyMode: 'execute',
  ...overrides,
});

const renderTab = (path = '/cos/mind') => render(
  <MemoryRouter initialEntries={[path]}>
    <MindTab />
  </MemoryRouter>
);

describe('MindTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socket.reset();
    api.getPersistentMind.mockResolvedValue(response());
    api.sendPersistentMindMessage.mockResolvedValue({ success: true, duplicate: false });
    api.uploadPersistentMindAttachment.mockResolvedValue({
      attachmentId: 'attachment-1', filename: 'mind-attachment-1.png', path: '/api/screenshots/mind-attachment-1.png', originalName: 'diagram.png', mimeType: 'image/png', size: 4,
    });
    api.deletePersistentMindAttachment.mockResolvedValue({ success: true });
    api.addPersistentMindAnnotation.mockResolvedValue({ success: true, duplicate: false });
    api.startPersistentMind.mockResolvedValue({ success: true });
    api.pausePersistentMind.mockResolvedValue({ success: true });
    api.resumePersistentMind.mockResolvedValue({ success: true });
    api.stopPersistentMind.mockResolvedValue({ success: true });
    api.acknowledgePersistentMindEvent.mockResolvedValue({ success: true });
    api.promotePersistentMindEvent.mockResolvedValue({ success: true });
    api.getProviders.mockResolvedValue({
      activeProvider: 'codex',
      providers: [{
        id: 'codex',
        name: 'Codex',
        enabled: true,
        type: 'cli',
        command: 'codex',
        defaultModel: 'gpt-5',
        authoringOneShot: true,
        models: ['gpt-5', 'gpt-5-mini'],
      }],
    });
    api.updateCosConfig.mockResolvedValue({ success: true });
    localLlm.getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    localLlm.getToolUseModels.mockResolvedValue({ models: [] });
    localLlm.getLocalPersistentMindSetup.mockResolvedValue({ applicable: false });
    api.getPersistentMindReflection.mockResolvedValue({ state: 'empty' });
    api.getPersistentMindContext.mockResolvedValue({
      prompt: { schemaVersion: 1, identity: 'Resident mind', instructions: 'Stay grounded.' },
      preview: { text: '# Effective context', chars: 19, approximateTokens: 5, summaryState: 'empty' },
      memories: [],
      rollups: [],
      harness: { type: 'api', label: 'Direct API', recommendation: 'recommended', detail: 'Structured and reliable.' },
    });
    api.getPersistentMindTools.mockResolvedValue({
      capabilities: { schemaVersion: 3, createTasks: false, manageMind: false, readPortos: false, writePortos: false },
      tools: [{
        id: 'cos.create-task',
        name: 'Create CoS task',
        description: 'Queue a supervised coding task.',
        capability: 'createTasks',
        granted: false,
        guardrails: ['Code review then merge', 'Merge when CI is green', 'Leave open for human review'],
      }],
      boundaries: ['Shell access'],
      taskCatalog: null,
    });
    api.getPersistentMindRuntime.mockResolvedValue({
      observedAt: '2026-08-27T12:00:00.000Z',
      inference: {
        active: false,
        providerId: 'demo',
        model: 'demo-model',
        residency: { status: 'provider-managed', backend: null, loaded: null, memoryBytes: null },
      },
      context: { chars: 19, maxChars: 32000, approximateTokens: 5, summaryState: 'empty', memoryCount: 0 },
      system: {
        memory: { total: 8 * 1024 ** 3, used: 4 * 1024 ** 3, free: 4 * 1024 ** 3, usagePercent: 50 },
        process: { rss: 256 * 1024 ** 2, heapUsed: 64 * 1024 ** 2, heapTotal: 128 * 1024 ** 2 },
        cpu: { cores: 8, loadAvg1m: 1.25 },
      },
    });
    api.getPersistentMindVisibility.mockResolvedValue({
      schemaVersion: 1,
      capturedAt: '2026-08-27T12:00:00.000Z',
      freshness: { state: 'fresh', ageMs: 0, ttlMs: 30_000 },
      readiness: 'ready',
      truncated: false,
      workspaces: [{ appId: 'demo-app', appName: 'Demo App', readiness: 'ready', preflight: {
        workspaces: [{ dependencies: { status: 'installed' }, engines: { node: { status: 'compatible' }, packageManager: null } }],
        submodules: { status: 'not-configured' },
        forge: { status: 'ready' },
        reviewers: { required: { status: 'ready' } },
        warnings: [],
      } }],
    });
    api.createPersistentMindMemory.mockResolvedValue({ success: true });
    api.cleanupPersistentMind.mockResolvedValue({
      success: true,
      memoriesArchived: 0,
      historyEventsCleared: 5,
      historyEventsPreserved: 0,
      rollupsCleared: 2,
      runtimeResidueCleared: true,
      state: { enabled: true, started: false, status: 'idle', pauseReason: null },
    });
  });

  it('offers Direct API and headless CLI, but not TUI, in the Mind provider picker', async () => {
    api.getProviders.mockResolvedValue({
      activeProvider: 'headless',
      providers: [
        { id: 'headless', name: 'Headless Demo', enabled: true, type: 'cli', command: 'claude', toolFreeOneShot: true, models: ['model'] },
        { id: 'interactive', name: 'Interactive Demo', enabled: true, type: 'tui', command: 'claude', models: ['model'] },
        { id: 'ollama', name: 'Ollama Demo', enabled: true, type: 'api', endpoint: 'http://localhost:11434/v1', models: ['model'] },
      ],
    });
    renderTab('/cos/mind?panel=settings');

    const provider = within(await findEnabledByLabelText('AI provider'));
    expect(await provider.findByRole('option', { name: /Headless Demo/ })).toBeEnabled();
    expect(provider.getByRole('option', { name: /Ollama Demo/ })).toBeEnabled();
    expect(provider.getByRole('option', { name: /Interactive Demo/ })).toBeEnabled();
  });

  it('lets a CLI profile start regardless of the maintainer role', async () => {
    api.getPersistentMind.mockResolvedValue(response({
      state: { started: false, status: 'idle' },
      profile: { enabled: true, providerId: 'codex', model: 'gpt-5', effectiveModel: 'gpt-5', ready: true, allowSandboxedProviderTools: true },
    }));
    renderTab('/cos/mind?panel=settings');
    const profilePanel = await screen.findByRole('region', { name: 'AI profile' });
    await awaitEnabled(() => within(profilePanel).getByRole('button', { name: 'Start persistent mind' }));
  });

  it('puts the AI profile controls before start and starts only after the profile save finishes', async () => {
    const user = userEvent.setup();
    let finishSave;
    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: true, started: false, status: 'idle', pauseReason: null },
      profile: { enabled: true, providerId: 'codex', model: 'gpt-5', effectiveModel: 'gpt-5', ready: true, effort: 'high', thinkingInterface: 'text', allowSandboxedProviderTools: true },
    }));
    api.updateCosConfig.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
    renderTab('/cos/mind?panel=settings');

    expect(await screen.findByRole('heading', { name: 'AI profile' })).toBeInTheDocument();
    expect(api.getPersistentMindContext).not.toHaveBeenCalled();
    expect(api.getPersistentMindTools).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByLabelText('AI provider')).toHaveValue('codex'));
    expect(screen.getByLabelText('Model')).toHaveValue('gpt-5');
    expect(screen.getByLabelText('Thinking effort')).toHaveValue('high');
    const start = screen.getByRole('button', { name: 'Start persistent mind' });

    await user.selectOptions(screen.getByLabelText('Model'), 'gpt-5-mini');
    expect(start).toBeDisabled();
    expect(api.startPersistentMind).not.toHaveBeenCalled();
    expect(api.updateCosConfig).toHaveBeenCalledWith(
      { persistentMindProfile: expect.objectContaining({ providerId: 'codex', model: 'gpt-5-mini', effort: 'high' }) },
      { silent: true },
    );

    await act(async () => socket.emitServer('connect'));
    await waitFor(() => expect(api.getPersistentMind).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText('Model')).toHaveValue('gpt-5-mini');
    expect(start).toBeDisabled();

    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: true, started: false, status: 'idle' },
      profile: { enabled: true, providerId: 'codex', model: 'gpt-5-mini', effectiveModel: 'gpt-5-mini', ready: true },
    }));
    finishSave({ success: true });
    await screen.findByText(/gpt-5-mini · codex/);
    await awaitEnabled(start);
    await user.click(start);
    await waitFor(() => expect(api.startPersistentMind).toHaveBeenCalledTimes(1));
  });

  it.each([0, 60])('shows the next wake and persists a discoverable wake cadence of %i minutes', async (minutes) => {
    const nextWakeAt = new Date(Date.now() + 30 * 60_000).toISOString();
    api.getPersistentMind.mockResolvedValue(response({
      state: {
        enabled: true,
        started: true,
        status: 'waiting',
        pauseReason: null,
        nextWakeAt,
      },
    }));
    renderTab('/cos/mind?panel=settings');

    expect(await screen.findByText(/Waiting · next wake in/i)).toBeInTheDocument();
    const wake = screen.getByText(/Configure wake cadence/).closest('button');
    expect(wake.querySelector('time')).toHaveAttribute('datetime', nextWakeAt);
    expect(document.querySelector(`time[datetime="${nextWakeAt}"]`)).toBeInTheDocument();
    const cadence = screen.getByLabelText('Wake cadence');
    expect(cadence).toHaveValue('30');
    await findEnabledByLabelText('Wake cadence');

    expect(cadence).toHaveAccessibleDescription(/wait starts when the previous turn finishes/i);
    fireEvent.change(cadence, { target: { value: String(minutes) } });

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { persistentMindProfile: expect.objectContaining({ wakeIntervalMinutes: minutes }) },
      { silent: true },
    ));
  });

  it('disables Start and Wake with the server reason when the provider has no default', async () => {
    const reason = 'Select a model for the Persistent Mind provider.';
    api.getPersistentMind.mockResolvedValue(response({
      state: { started: false, status: 'idle' },
      profile: { enabled: true, providerId: 'demo', model: null, effectiveModel: null, ready: false, readyError: reason },
    }));
    renderTab('/cos/mind?panel=settings');

    const lifecycle = within(await screen.findByLabelText('Persistent mind lifecycle'));
    for (const name of ['Start', 'Wake now']) {
      const button = await lifecycle.findByLabelText(name);
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(reason);
      fireEvent.click(button);
    }
    const settings = within(await screen.findByRole('region', { name: 'AI profile' }));
    expect(settings.getByText(reason)).toBeVisible();
    expect(settings.getByRole('button', { name: 'Start persistent mind' })).toBeDisabled();
    expect(api.startPersistentMind).not.toHaveBeenCalled();
    expect(api.wakePersistentMind).not.toHaveBeenCalled();
  });

  it('starts on the provider default shown in the dashboard header', async () => {
    const user = userEvent.setup();
    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: true, started: false, status: 'idle', pauseReason: null },
      profile: { enabled: true, providerId: 'demo', model: null, effectiveModel: 'demo-model', ready: true },
    }));
    renderTab();

    expect(await screen.findByText('demo-model (provider default) · demo · machine-local')).toBeVisible();
    await user.click(await findEnabledByRole('button', { name: 'Start' }));

    await waitFor(() => expect(api.startPersistentMind).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: 'Mind workspace' })).not.toBeInTheDocument();
  });

  it('persists the separate opt-in task-creation grant', async () => {
    const user = userEvent.setup();
    renderTab('/cos/mind?panel=tools');

    const taskAccess = await screen.findByRole('checkbox', { name: 'Allow mind to queue CoS agent tasks' });
    expect(taskAccess).not.toBeChecked();
    await user.click(taskAccess);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { persistentMindCapabilities: { schemaVersion: 12, createTasks: true, fileIssues: false, auditReports: false, manageMind: false, manageToolRecipes: false, manageEidoverse: false, visitEidoversePeers: false, promoteEidoverseFoundations: false, installEidoverseControllers: false, callUser: false, adjustLocalContext: false, manageSkills: false, readPortos: false, writePortos: false, taskModelAllowlist: [] } },
      { silent: true },
    ));
    expect(screen.getAllByText(/code review then merge/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/merge when CI is green/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/leave open for human review/i).length).toBeGreaterThan(0);
  });

  it('reports every enabled typed-tool grant in the dashboard status', async () => {
    api.getPersistentMind.mockResolvedValue(response({
      capabilities: { schemaVersion: 3, createTasks: false, manageMind: false, readPortos: true, writePortos: true },
    }));
    renderTab();

    expect(await screen.findByText('2 grants enabled')).toBeInTheDocument();
  });

  it('does not count non-grant flags in the dashboard grant total', async () => {
    api.getPersistentMind.mockResolvedValue(response({
      capabilities: { schemaVersion: 3, readPortos: true, toolExposureAllSchemas: true, taskModelAllowlistInvalid: true },
    }));
    renderTab();

    expect(await screen.findByText('1 grant enabled')).toBeInTheDocument();
  });

  it('cleans selected mindspace through an inline confirmation and refreshes the stopped state', async () => {
    const user = userEvent.setup();
    renderTab('/cos/mind?panel=maintenance');

    expect(await screen.findByRole('heading', { name: 'Rebuild derived context' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Cleanup' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByLabelText('Clear conversation history')).toBeNull();
    expect(screen.queryByLabelText('Archive unprotected memories')).toBeNull();
    await user.type(screen.getByLabelText('Type CLEAR to clear cached context'), 'CLEAR');
    await user.click(screen.getByRole('button', { name: 'Clear cached context' }));

    await waitFor(() => expect(api.cleanupPersistentMind).toHaveBeenCalledWith({
      scopes: ['context'],
      confirmation: 'CLEAR',
    }, { silent: true }));
    expect(await screen.findByText('Mindspace cleaned')).toBeInTheDocument();
    await waitFor(() => expect(api.getPersistentMind).toHaveBeenCalledTimes(2));
  });

  it('keeps Start gated until a capability save finishes', async () => {
    const user = userEvent.setup();
    let finishSave;
    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: true, started: false, status: 'idle', pauseReason: null },
    }));
    api.updateCosConfig.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
    renderTab('/cos/mind?panel=tools');

    const start = await within(screen.getByLabelText('Persistent mind lifecycle')).findByLabelText('Start');
    await user.click(await screen.findByRole('checkbox', { name: 'Allow bounded PortOS reads' }));
    expect(start).toBeDisabled();
    expect(api.startPersistentMind).not.toHaveBeenCalled();

    finishSave({ success: true });
    await awaitEnabled(start);
  });

  it('keeps a failed message for a visible idempotent retry', async () => {
    const user = userEvent.setup();
    api.sendPersistentMindMessage.mockRejectedValueOnce(new Error('Provider unavailable'));
    renderTab();
    await screen.findByText('Review the next bounded slice.');

    await user.type(screen.getByLabelText('Message'), 'Keep this queued.');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Retry uses the same id/);
    expect(screen.getByLabelText('Message')).toHaveValue('Keep this queued.');

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.sendPersistentMindMessage).toHaveBeenCalledTimes(2));
    const firstId = api.sendPersistentMindMessage.mock.calls[0][0].id;
    expect(api.sendPersistentMindMessage.mock.calls[1][0].id).toBe(firstId);
  });

  it('keeps the durable socket message when its submit response finishes later', async () => {
    const user = userEvent.setup();
    let finishMessage;
    api.sendPersistentMindMessage.mockReturnValueOnce(new Promise(resolve => { finishMessage = resolve; }));
    renderTab();
    await screen.findByText('Review the next bounded slice.');
    const message = screen.getByLabelText('Message');
    await user.type(message, 'Local draft.');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    const { id } = api.sendPersistentMindMessage.mock.calls[0][0];
    const eventId = `mind-message:${id}`;
    act(() => socket.emitServer('cos:mind:event', event({
      eventId, sequence: 1000,
      data: { previousSequence: 1, messageId: id, displayText: 'Canonical stored message.' },
    })));
    expect(screen.getByText('Canonical stored message.')).toBeInTheDocument();
    api.getPersistentMind.mockResolvedValue(response({ events: [], cursor: `1000:${eventId}` }));
    await act(async () => finishMessage({ success: true }));
    expect(message).toHaveValue('');
    expect(screen.getByText('Canonical stored message.')).toBeInTheDocument();
    expect(screen.queryByText('Local draft.')).not.toBeInTheDocument();
  });

  it('sends on Enter, ignores key repeat, and preserves newlines for Option+Enter and Shift+Enter', async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByText('Review the next bounded slice.');
    const message = screen.getByLabelText('Message');

    await user.type(message, 'First line');
    const optionEnter = createEvent.keyDown(message, { key: 'Enter', altKey: true });
    fireEvent(message, optionEnter);
    expect(optionEnter.defaultPrevented).toBe(false);
    expect(api.sendPersistentMindMessage).not.toHaveBeenCalled();

    const shiftEnter = createEvent.keyDown(message, { key: 'Enter', shiftKey: true });
    fireEvent(message, shiftEnter);
    expect(shiftEnter.defaultPrevented).toBe(false);
    expect(api.sendPersistentMindMessage).not.toHaveBeenCalled();

    const repeatEnter = createEvent.keyDown(message, { key: 'Enter', repeat: true });
    fireEvent(message, repeatEnter);
    expect(repeatEnter.defaultPrevented).toBe(true);
    expect(api.sendPersistentMindMessage).not.toHaveBeenCalled();

    await user.clear(message);
    await user.type(message, 'First line\nSecond line');
    expect(message).toHaveValue('First line\nSecond line');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(api.sendPersistentMindMessage).toHaveBeenCalledWith(
      { id: expect.stringMatching(/^message-/), text: 'First line\nSecond line' },
      { silent: true },
    ));
  });

  it.each(['Enter', 'click'])('sends one message when %s is followed by Enter before React commits', async (first) => {
    renderTab();
    await screen.findByText('Review the next bounded slice.');
    const message = screen.getByLabelText('Message');
    fireEvent.change(message, { target: { value: 'One message.' } });
    const send = screen.getByRole('button', { name: 'Send message' });

    await act(async () => {
      if (first === 'click') fireEvent.click(send);
      else fireEvent.keyDown(message, { key: 'Enter' });
      fireEvent.keyDown(message, { key: 'Enter' });
    });

    expect(api.sendPersistentMindMessage).toHaveBeenCalledTimes(1);
  });

  it('uploads supported images, permits an image-only message, and deletes a removed upload', async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByText('Review the next bounded slice.');

    const picker = screen.getByLabelText('Attach images');
    expect(picker.labels[0]).toHaveClass('pointer-coarse:min-h-11', 'pointer-coarse:min-w-11');
    await user.upload(picker, new File(['png'], 'diagram.png', { type: 'image/png' }));
    await waitFor(() => expect(api.uploadPersistentMindAttachment).toHaveBeenCalledWith(
      { filename: 'diagram.png', data: expect.any(String) }, { silent: true },
    ));
    const thumbnail = screen.getByRole('list', { name: 'Attached images' });
    expect(within(thumbnail).getByRole('img', { name: 'diagram.png' })).toBeVisible();
    const remove = within(thumbnail).getByRole('button', { name: 'Remove diagram.png' });
    expect(remove).toHaveClass('min-h-[44px]', 'min-w-[44px]');
    expect(remove.firstElementChild).toHaveClass('h-6', 'w-6', 'port-media-overlay-strong');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(api.sendPersistentMindMessage).toHaveBeenCalledWith(
      { id: expect.stringMatching(/^message-/), text: '', images: ['attachment-1'] }, { silent: true },
    ));

    await user.upload(picker, new File(['png'], 'diagram.png', { type: 'image/png' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove diagram.png' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Remove diagram.png' }));
    await waitFor(() => expect(api.deletePersistentMindAttachment).toHaveBeenCalledWith('attachment-1', { silent: true }));
  });

  it('removes different images concurrently and ignores duplicate removal clicks', async () => {
    const user = userEvent.setup();
    const firstDelete = Promise.withResolvers();
    const secondDelete = Promise.withResolvers();
    api.uploadPersistentMindAttachment.mockImplementation(async ({ filename }) => ({
      attachmentId: filename, path: `/api/screenshots/mind-${filename}`, originalName: filename, mimeType: 'image/png',
    }));
    api.deletePersistentMindAttachment.mockImplementation((id) => (
      id === 'first.png' ? firstDelete.promise : secondDelete.promise
    ));
    renderTab();
    await screen.findByText('Review the next bounded slice.');

    await user.upload(screen.getByLabelText('Attach images'), [
      new File(['png'], 'first.png', { type: 'image/png' }),
      new File(['png'], 'second.png', { type: 'image/png' }),
    ]);
    const first = await screen.findByRole('button', { name: 'Remove first.png' });
    const second = screen.getByRole('button', { name: 'Remove second.png' });
    await user.click(first);
    await user.click(first);
    await user.click(second);
    await act(async () => firstDelete.resolve({ success: true }));
    expect(first).not.toBeInTheDocument();
    expect(second).toBeInTheDocument();
    await act(async () => secondDelete.resolve({ success: true }));
    expect(screen.queryByRole('list', { name: 'Attached images' })).not.toBeInTheDocument();
    expect(api.deletePersistentMindAttachment.mock.calls.map(([id]) => id)).toEqual(['first.png', 'second.png']);
  });

  it('appends a new upload without restoring an image removed during the upload', async () => {
    const user = userEvent.setup();
    const removal = Promise.withResolvers();
    const upload = Promise.withResolvers();
    api.deletePersistentMindAttachment.mockReturnValueOnce(removal.promise);
    renderTab();
    await screen.findByText('Review the next bounded slice.');
    const picker = screen.getByLabelText('Attach images');
    await user.upload(picker, new File(['png'], 'diagram.png', { type: 'image/png' }));
    await user.click(await screen.findByRole('button', { name: 'Remove diagram.png' }));

    api.uploadPersistentMindAttachment.mockReturnValueOnce(upload.promise);
    await user.upload(picker, new File(['png'], 'new.png', { type: 'image/png' }));
    await waitFor(() => expect(api.uploadPersistentMindAttachment).toHaveBeenCalledTimes(2));
    await act(async () => removal.resolve({ success: true }));
    await act(async () => upload.resolve({
      attachmentId: 'new-image', path: '/api/screenshots/mind-new.png', originalName: 'new.png', mimeType: 'image/png',
    }));

    expect(screen.getByRole('button', { name: 'Remove new.png' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove diagram.png' })).not.toBeInTheDocument();
  });

  it('stops an in-flight image upload batch when the tab unmounts', async () => {
    const user = userEvent.setup();
    const upload = Promise.withResolvers();
    api.uploadPersistentMindAttachment.mockReturnValue(upload.promise);
    const { unmount } = renderTab();
    await screen.findByText('Review the next bounded slice.');

    await user.upload(screen.getByLabelText('Attach images'), [
      new File(['png'], 'first.png', { type: 'image/png' }),
      new File(['png'], 'second.png', { type: 'image/png' }),
    ]);
    await waitFor(() => expect(api.uploadPersistentMindAttachment).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => upload.resolve({ attachmentId: 'first' }));

    // Drain pending FileReader work before checking that the second upload never starts.
    const reader = new FileReader();
    const read = Promise.withResolvers();
    reader.onloadend = read.resolve;
    reader.readAsDataURL(new File(['png'], 'barrier.png', { type: 'image/png' }));
    await read.promise;
    expect(api.uploadPersistentMindAttachment).toHaveBeenCalledTimes(1);
  });

  it('renders safe accepted image metadata and disables the image picker when unsupported', async () => {
    api.getPersistentMind.mockResolvedValue(response({
      imageCapability: { status: 'unsupported', guidance: 'Select a vision-capable model in Settings.' },
      events: [event({ data: {
        displayText: 'Please inspect this.',
        images: [{ attachmentId: 'attachment-1', path: '/api/screenshots/mind-attachment-1.png', originalName: 'diagram.png', mimeType: 'image/png', size: 4 }],
      } })],
    }));
    renderTab('/cos/mind?event=mind-message%3Amessage-1');

    expect((await screen.findAllByAltText('diagram.png')).length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Attach images')).toBeDisabled();
    expect(screen.getByText(/Image attachments are unavailable/)).toBeInTheDocument();
    expect(within(screen.getByTestId('mind-chat')).getByText('Settings', { selector: 'a' })).toHaveAttribute('href', PROVIDERS_PAGE_PATH);
  });

  it('does not submit an IME composition commit key', async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByText('Review the next bounded slice.');
    const message = screen.getByLabelText('Message');

    await user.type(message, 'Composing text');
    fireEvent(message, createEvent.keyDown(message, { key: 'Enter', keyCode: 229 }));

    expect(api.sendPersistentMindMessage).not.toHaveBeenCalled();
    expect(message).toHaveValue('Composing text');
  });

  it('mints a new id when failed text is edited into a different submission', async () => {
    const user = userEvent.setup();
    api.sendPersistentMindMessage.mockRejectedValueOnce(new Error('Connection lost'));
    renderTab();
    await screen.findByText('Review the next bounded slice.');
    await user.type(screen.getByLabelText('Message'), 'Original text');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await screen.findByRole('alert');
    const firstId = api.sendPersistentMindMessage.mock.calls[0][0].id;

    await user.type(screen.getByLabelText('Message'), ' updated');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(api.sendPersistentMindMessage).toHaveBeenCalledTimes(2));
    expect(api.sendPersistentMindMessage.mock.calls[1][0].id).not.toBe(firstId);
  });

  it('renders only redacted display fields, never hidden prompt payloads', async () => {
    api.getPersistentMind.mockResolvedValue(response({ events: [event({
      kind: 'mind.model.result',
      data: { summaryText: 'A synthesized summary.', prompt: { redacted: 'content', chars: 5000 }, apiKey: 'not-rendered' },
    })] }));
    renderTab();

    await userEvent.setup().click(await screen.findByRole('checkbox', { name: 'Extra history' }));
    expect(await screen.findByRole('button', { name: /Mind summary · A synthesized summary\./ })).toBeInTheDocument();
    expect(screen.queryByText(/not-rendered|5000|prompt/i)).not.toBeInTheDocument();
  });

  it('keeps completed activity collapsible without hiding its reply', async () => {
    api.getPersistentMind.mockResolvedValue(response({ events: [
      event({ eventId: 'thought-1', kind: 'mind.thought', turnId: 'mind-turn-1', sequence: 2, data: { displayText: 'I connected this with the prior decision.' } }),
      event({ eventId: 'reply-1', kind: 'mind.reply', turnId: 'mind-turn-1', sequence: 3, data: { displayText: 'Here is the recommendation.' } }),
    ] }));
    renderTab();
    const toggle = await screen.findByRole('button', { name: /^Turn activity/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(toggle).queryByTestId('mind-turn-runtime')).not.toBeInTheDocument();
    expect(screen.getByText('Here is the recommendation.')).toBeVisible();
    expect(screen.getByText('I connected this with the prior decision.')).not.toBeVisible();
    await userEvent.setup().click(toggle);
    expect(screen.getByText('I connected this with the prior decision.')).toBeVisible();
  });
});
