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
  it('retains an over-limit message and refuses both Send and Enter', async () => {
    renderTab();
    const input = await screen.findByLabelText('Message');
    await screen.findByText('Review the next bounded slice.');
    fireEvent.change(input, { target: { value: 'x'.repeat(9000) } });
    expect(input.value).toHaveLength(9000);
    expect(screen.getByText('9,000 / 8,000 · 1,000 characters over the limit')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(api.sendPersistentMindMessage).not.toHaveBeenCalled();
  });

  it('retains and blocks an over-limit annotation', async () => {
    renderTab('/cos/mind?event=mind-message%3Amessage-1');
    const input = await screen.findByLabelText('Add a note');
    fireEvent.change(input, { target: { value: 'x'.repeat(8001) } });
    expect(input.value).toHaveLength(8001);
    expect(screen.getByText('8,001 / 8,000 · 1 character over the limit')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add note' })).toBeDisabled();
  });

  it('retains and blocks an over-limit curated memory', async () => {
    renderTab('/cos/mind?panel=memories');
    const input = await screen.findByLabelText('Add a durable memory');
    fireEvent.change(input, { target: { value: 'x'.repeat(10241) } });
    expect(input.value).toHaveLength(10241);
    expect(screen.getByText('10241 / 10240 — over limit')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add memory' })).toBeDisabled();
  });

  it('retains an in-flight visibility invalidation but drops queued reads after unmount', async () => {
    let resolveVisibility;
    api.getPersistentMindVisibility.mockReturnValueOnce(new Promise(resolve => { resolveVisibility = resolve; }));
    const view = renderTab();
    await screen.findByText('Review the next bounded slice.');
    act(() => socket.emitServer('cos:mind:visibility', {}));
    expect(api.getPersistentMindVisibility).toHaveBeenCalledTimes(1);
    await act(async () => resolveVisibility({ readiness: 'ready' }));
    expect(api.getPersistentMindVisibility).toHaveBeenCalledTimes(2);

    let resolveHistory;
    api.getPersistentMind.mockReturnValueOnce(new Promise(resolve => { resolveHistory = resolve; }));
    act(() => socket.emitServer('connect'));
    act(() => socket.emitServer('connect'));
    const before = api.getPersistentMind.mock.calls.length;
    view.unmount();
    await act(async () => resolveHistory(response({ hasMore: true })));
    expect(api.getPersistentMind).toHaveBeenCalledTimes(before);
  });

  it('applies live events and status locally, and reconciles visibility only when invalidated', async () => {
    const view = renderTab();
    await screen.findByText('Review the next bounded slice.');
    vi.useFakeTimers();
    const reads = [api.getPersistentMind, api.getPersistentMindRuntime, api.getPersistentMindVisibility];
    const counts = () => reads.map(read => read.mock.calls.length);
    try {
      const initial = counts();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(counts()).toEqual(initial);
      await act(async () => {
        socket.emitServer('cos:mind:event', event({
          eventId: 'new-reply', sequence: 1000, kind: 'mind.reply',
          data: { previousSequence: 1, displayText: 'A reply from the socket.' },
        }));
        socket.emitServer('cos:mind:status', { ...response().state, queuedMessageCount: 2 });
      });
      expect(screen.getByText('A reply from the socket.')).toBeInTheDocument();
      expect(screen.getByText('2 queued messages')).toBeInTheDocument();
      expect(counts()).toEqual(initial);

      // Reconnect uses the last confirmed socket cursor, and refreshes telemetry.
      api.getPersistentMind.mockResolvedValue(response({ events: [], cursor: '1000:new-reply' }));
      await act(async () => socket.emitServer('connect'));
      expect(api.getPersistentMind).toHaveBeenLastCalledWith({ cursor: '1000:new-reply', limit: 200 }, { silent: true });
      expect(counts()).toEqual(initial.map(count => count + 1));
      const before = counts();
      await act(async () => socket.emitServer('cos:mind:visibility', {}));
      expect(counts()).toEqual([before[0], before[1], before[2] + 1]);

      const hidden = counts();
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await act(async () => socket.emitServer('cos:mind:visibility', {}));
      expect(counts()).toEqual(hidden);
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(counts()).toEqual(hidden.map(count => count + 1));
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(counts()).toEqual(hidden.map(count => count + 1));
      view.unmount();
      await act(async () => {
        socket.emitServer('connect');
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(counts()).toEqual(hidden.map(count => count + 1));
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    }
  });

  it('shows a prominent chosen identity and applies a rename from the trajectory payload', async () => {
    api.getPersistentMind.mockResolvedValue(response({ identity: { mindId: 'cos-persistent-mind', name: 'Example Star' } }));
    renderTab();
    expect(await screen.findByRole('heading', { name: 'Example Star' })).toHaveAttribute('aria-live', 'polite');
    act(() => socket.emitServer('cos:mind:event', event({
      kind: 'mind.capability.result', eventId: 'name-2', sequence: 2,
      data: { previousSequence: 1, tool: 'mind.choose-name', success: true, displayText: 'Chosen display name: Étoile' },
    })));
    expect(screen.getByRole('heading', { name: 'Étoile' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Example Star' })).not.toBeInTheDocument();
    expect(api.getPersistentMind).toHaveBeenCalledTimes(1);
  });

  it('shows the unnamed state without confusing the provider model with identity', async () => {
    renderTab();
    expect(await screen.findByRole('heading', { name: 'Name not yet chosen' })).toBeInTheDocument();
    expect(screen.getByText(/Free to change later/)).toBeInTheDocument();
  });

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

  it('offers one named icon with a tooltip per available action', async () => {
    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: true, started: true, status: 'paused', pauseReason: null },
    }));
    renderTab();
    await screen.findByText('Mind paused');
    const actions = within(screen.getByRole('group', { name: 'Persistent mind lifecycle' }));
    const labels = ['Wake now', 'Resume', 'Stop', 'Settings', 'Tools & permissions', 'Reload'];
    expect(actions.getAllByRole('button')).toHaveLength(labels.length);
    await findEnabledByRole('button', { name: 'Reload' });
    const drawings = labels.map((name) => {
      const button = actions.getByRole('button', { name });
      expect(button.closest('[title]')).toHaveAttribute('title', name);
      expect(button.textContent).toBe('');
      const icon = button.querySelector('svg');
      expect(icon).toHaveAttribute('aria-hidden', 'true');
      return icon.innerHTML;
    });
    expect(new Set(drawings).size).toBe(labels.length);
  });

  it('offers an immediate wake and displays failures', async () => {
    api.wakePersistentMind.mockRejectedValue(new Error('Wake unavailable'));
    renderTab();
    const button = await findEnabledByRole('button', { name: 'Wake now' });
    fireEvent.click(button);
    await screen.findByText('Wake unavailable');
    expect(api.wakePersistentMind).toHaveBeenCalledWith({ silent: true });
  });

  it('restores event details from the URL and keeps the chat composer single-purpose', async () => {
    renderTab('/cos/mind?event=mind-message%3Amessage-1');

    expect((await screen.findByText('Review the next bounded slice.', { selector: 'button span' })).closest('button')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('mind-chat')).toHaveClass('flex');
    expect(screen.getByRole('dialog', { name: 'User input' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Input type')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('mind-chat')).getByLabelText('Message')).toBeInTheDocument();
  });

  it('keeps a stale event link open with a clear unavailable detail', async () => {
    renderTab('/cos/mind?event=mind-message%3Aexpired');

    await screen.findByText('Review the next bounded slice.');
    const details = screen.getByRole('dialog', { name: 'Event details' });
    expect(within(details).getByText('This event is no longer available in the retained conversation history.')).toBeInTheDocument();
    expect(within(details).queryByRole('button', { name: 'Promote to memory' })).not.toBeInTheDocument();
  });

  it('fills remaining desktop height and auto-grows the composer', async () => {
    renderTab();
    await screen.findByText('Review the next bounded slice.');

    const chat = screen.getByTestId('mind-chat');
    // Desktop fills the leftover column height; narrower viewports keep the
    // dvh-relative box, and neither is capped by the old 54rem ceiling.
    expect(chat.className).toContain('cos-wide:flex-1');
    expect(chat.className).toContain('cos-wide:min-h-0');
    expect(chat.className).toContain('h-[68dvh]');
    expect(chat.className).not.toMatch(/max-h-\[54rem\]/);

    // AutoSizeTextarea sets the height from content, so the composer must not
    // be a hand-resized fixed box any more.
    const message = within(chat).getByLabelText('Message');
    expect(message).toHaveClass('resize-none');
    expect(message.className).not.toMatch(/resize-y/);
  });

  it('keeps annotations in message details instead of the primary composer', async () => {
    const user = userEvent.setup();
    renderTab('/cos/mind?event=mind-message%3Amessage-1');

    await user.type(await screen.findByLabelText('Add a note'), 'Keep this linked context.');
    await user.click(screen.getByRole('button', { name: 'Add note' }));

    await waitFor(() => expect(api.addPersistentMindAnnotation).toHaveBeenCalledWith({
      id: expect.stringMatching(/^annotation-/),
      text: 'Keep this linked context.',
      targetEventId: 'mind-message:message-1',
    }, { silent: true }));
  });

  it('sends one request when the note button is activated twice before React commits', async () => {
    renderTab('/cos/mind?event=mind-message%3Amessage-1');
    fireEvent.change(await screen.findByLabelText('Add a note'), { target: { value: 'New note.' } });
    const addNote = screen.getByRole('button', { name: 'Add note' });

    await act(async () => {
      fireEvent.click(addNote);
      fireEvent.click(addNote);
    });

    expect(api.addPersistentMindAnnotation).toHaveBeenCalledTimes(1);
  });

  it.each(['/cos/mind', '/cos/mind?panel=tools'])('shows loading while the history read is pending on %s', async (path) => {
    api.getPersistentMind.mockReturnValueOnce(new Promise(() => {}));
    renderTab(path);

    expect(await screen.findByText('Loading identity…')).toBeInTheDocument();
    expect(screen.getByText('Loading profile…')).toBeInTheDocument();
    expect(screen.queryByText(/Could not load the persistent mind conversation/)).toBeNull();
  });

  it.each(['/cos/mind', '/cos/mind?panel=tools'])('retries a failed initial history read on %s', async (path) => {
    const user = userEvent.setup();
    api.getPersistentMind.mockRejectedValueOnce(new Error('Server unreachable'));
    renderTab(path);

    expect(await screen.findByText(/Could not load the persistent mind conversation.*Server unreachable/)).toBeInTheDocument();
    expect(screen.queryByText('Loading identity…')).toBeNull();
    expect(screen.queryByText('Loading profile…')).toBeNull();
    expect(screen.queryByText('Start the conversation')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('demo-model · demo · machine-local')).toBeInTheDocument();
    expect(api.getPersistentMind).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Could not load the persistent mind conversation/)).toBeNull();
  });

  it('backfills a missing predecessor once, preserving live events and status that arrive during the read', async () => {
    renderTab();
    await screen.findByText('Review the next bounded slice.');
    const reply = (sequence, previousSequence) => event({
      kind: 'mind.reply', eventId: `reply-${sequence}`, sequence,
      data: { previousSequence, displayText: `Reply ${sequence}` },
    });

    let finishHistory;
    api.getPersistentMind.mockReturnValueOnce(new Promise(resolve => { finishHistory = resolve; }));
    act(() => {
      socket.emitServer('cos:mind:event', reply(12, 10));
      socket.emitServer('cos:mind:event', reply(15, 12));
      socket.emitServer('cos:mind:event', reply(15, 12));
      socket.emitServer('cos:mind:status', { ...response().state, queuedMessageCount: 3 });
    });
    expect(api.getPersistentMind).toHaveBeenLastCalledWith({ cursor: '1:mind-message:message-1', limit: 200 }, { silent: true });
    await act(async () => finishHistory(response({ events: [reply(10, 1), reply(12, 10)], cursor: '12:reply-12' })));

    for (const sequence of [10, 12, 15]) {
      expect(screen.getAllByText(`Reply ${sequence}`)).toHaveLength(1);
    }
    expect(screen.getByText('3 queued messages')).toBeInTheDocument();
    expect(api.getPersistentMind).toHaveBeenCalledTimes(2);
    expect(api.getPersistentMindRuntime).toHaveBeenCalledTimes(1);
    expect(api.getPersistentMindVisibility).toHaveBeenCalledTimes(1);
  });

  it('shows an explicit reload state when reconnect backfill reports a gap', async () => {
    api.getPersistentMind.mockResolvedValue(response({ gap: true }));
    renderTab();

    expect(await screen.findByText('History gap detected')).toBeInTheDocument();
    expect(screen.getByText(/reloaded from the newest bounded snapshot/i)).toBeInTheDocument();
  });

  it('adopts a null server cursor after a fully pruned gap', async () => {
    renderTab();
    await screen.findByText('Review the next bounded slice.');
    api.getPersistentMind.mockResolvedValueOnce(response({ events: [], cursor: null, gap: true }));
    await act(async () => { socket.emitServer('connect'); });
    await waitFor(() => expect(api.getPersistentMind).toHaveBeenCalledTimes(2));

    api.getPersistentMind.mockResolvedValueOnce(response());
    await act(async () => { socket.emitServer('connect'); });
    await waitFor(() => expect(api.getPersistentMind).toHaveBeenCalledTimes(3));
    expect(api.getPersistentMind.mock.calls[2][0].cursor).toBeNull();
  });

  it('keeps a bounded initial snapshot free of a history banner', async () => {
    api.getPersistentMind.mockResolvedValue(response({ truncated: true }));
    renderTab();
    await screen.findByText('Review the next bounded slice.');
    expect(screen.queryByText('Showing recent history')).not.toBeInTheDocument();
  });

  it('opens settings from the header and drafts a repair while showing explicit recheck progress', async () => {
    const user = userEvent.setup();
    const diagnostics = {
      capturedAt: '2026-09-05T12:00:00Z', readiness: 'blocked',
      workspaces: [{ appId: 'example-app', appName: 'Example App', readiness: 'blocked', preflight: {
        workspaces: [{ id: 'root', dependencies: { status: 'installed' }, engines: { packageManager: { name: 'npm', required: '>=12.0.0', actual: '11.0.0', status: 'incompatible' } } }],
        warnings: [{ code: 'workspace-engines-unavailable', check: 'engines', message: 'Engine mismatch.' }],
      } }],
    };
    api.getPersistentMindVisibility.mockResolvedValue(diagnostics);
    renderTab();
    await user.click(await screen.findByRole('button', { name: 'Settings', exact: true }));
    expect(await screen.findByRole('heading', { name: 'AI profile' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close mind workspace' }));
    await user.click(screen.getByRole('button', { name: 'Environment details' }));
    expect(await screen.findByText('11.0.0')).toBeInTheDocument();
    let finishRefresh;
    api.getPersistentMindVisibility.mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }));
    await user.click(screen.getByRole('button', { name: 'Recheck workspaces' }));
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    expect(api.getPersistentMindVisibility).toHaveBeenLastCalledWith({ refresh: true, silent: true });
    await act(async () => finishRefresh(diagnostics));
    expect(screen.getByRole('button', { name: 'Recheck workspaces' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Draft repair request' }));
    expect(screen.getByPlaceholderText('Message Persistent Mind').value).toContain('app ID: example-app');
    expect(api.sendPersistentMindMessage).not.toHaveBeenCalled();
  });

  it('enables the saved AI profile without starting a wake', async () => {
    const user = userEvent.setup();
    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: false, started: false, status: 'idle' },
      profile: { enabled: false },
    }));
    renderTab('/cos/mind?panel=settings');

    const toggle = await findEnabledByRole('checkbox', { name: 'Enable persistent mind profile' });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);

    expect(api.updateCosConfig).toHaveBeenCalledWith(
      { persistentMindProfile: expect.objectContaining({ enabled: true, thinkingInterface: 'text' }) },
      { silent: true },
    );
    expect(api.startPersistentMind).not.toHaveBeenCalled();
    expect(api.wakePersistentMind).not.toHaveBeenCalled();
  });

  it('sets the recommended installed Splash model from Configure without starting Mind', async () => {
    const user = userEvent.setup();
    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: false, started: false, status: 'idle', pauseReason: null },
      profile: { enabled: false, providerId: '', model: '' },
    }));
    localLlm.getLocalPersistentMindSetup.mockResolvedValue({
      applicable: true, ready: true, providerEnabled: true, canConfigureMind: true,
      recommendation: { audience: 'apple-silicon', machine: 'Apple Silicon', modelLabel: 'Inkling 2 Mini', providerId: 'splash', providerLabel: 'Splash' },
    });
    const profile = { enabled: true, providerId: 'splash', model: 'inkling2-mini' };
    localLlm.applyLocalPersistentMindSetup.mockImplementation(async () => {
      api.getPersistentMind.mockResolvedValue(response({
        state: { enabled: true, started: false, status: 'idle' },
        profile: { ...profile, effectiveModel: profile.model, ready: true },
      }));
      return { success: true, providerId: 'splash', profile };
    });
    renderTab();
    await user.click(await findEnabledByRole('button', { name: 'Configure', exact: true }));
    await user.click(await screen.findByRole('button', { name: 'Use Splash for Persistent Mind' }));
    expect(localLlm.applyLocalPersistentMindSetup).toHaveBeenCalledWith({ setMindProfile: true, providerId: 'splash' }, { silent: true });
    expect(await screen.findByText(/inkling2-mini · splash/)).toBeInTheDocument();
    expect(api.startPersistentMind).not.toHaveBeenCalled();
    expect(api.wakePersistentMind).not.toHaveBeenCalled();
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

  it('shows how long each completed, paused, and live turn operated on its turn activity report', async () => {
    api.getPersistentMind.mockResolvedValue(response({
      state: { ...response().state, status: 'thinking', activeTurnId: 'mind-turn-live' },
      events: [
        event({ kind: 'mind.wake', turnId: 'mind-turn-hist', eventId: 'wake-hist', sequence: 1, at: '2026-08-26T12:00:00.000Z' }),
        event({ kind: 'mind.turn.completed', turnId: 'mind-turn-hist', eventId: 'done-hist', sequence: 2, at: '2026-08-26T12:02:15.000Z',
          data: { summaryText: 'Historical turn' } }),
        event({ kind: 'mind.wake', turnId: 'mind-turn-paused', eventId: 'wake-paused', sequence: 3, at: '2026-08-26T12:05:00.000Z' }),
        event({ kind: 'mind.paused', turnId: 'mind-turn-paused', eventId: 'pause-paused', sequence: 4, at: '2026-08-26T12:05:30.000Z',
          data: { status: 'paused', error: 'Paused by user' } }),
        event({ kind: 'mind.wake', turnId: 'mind-turn-live', eventId: 'wake-live', sequence: 5, at: '2026-08-26T12:10:00.000Z' }),
      ],
    }));
    api.getPersistentMindRuntime.mockResolvedValue(thinkingRuntime({ turnId: 'mind-turn-live', elapsedMs: 160_000 }));
    renderTab();

    const histToggle = await screen.findByRole('button', { name: /Turn activity Historical turn/ });
    expect(within(histToggle).getByTestId('mind-turn-runtime')).toHaveTextContent('2m 15s');

    const pausedToggle = screen.getByRole('button', { name: /Turn activity Preparing context/ });
    expect(within(pausedToggle).getByTestId('mind-turn-runtime')).toHaveTextContent('30s');

    const liveToggle = screen.getByRole('button', { name: /^Live turn activity/ });
    await waitFor(() => expect(within(liveToggle).getByTestId('mind-turn-runtime')).toHaveTextContent('2m 40s'));
  });

  it('shows a quiet maintenance receipt without expanding the completed turn', async () => {
    const turnId = 'mind-turn-receipt';
    api.getPersistentMind.mockResolvedValue(response({ events: [
      event({ kind: 'mind.wake', turnId, eventId: 'wake-receipt', sequence: 1 }),
      event({ kind: 'mind.maintainer.reservation', turnId, eventId: 'model-reservation', sequence: 2 }),
      event({ kind: 'mind.turn.completed', turnId, eventId: 'done-receipt', sequence: 3,
        data: { summaryText: 'Checked: 2 active agents. No Mind tools run.' } }),
    ] }));
    renderTab();
    const toggle = await screen.findByRole('button', { name: /Turn activity Checked: 2 active agents/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: /^System state/ })).not.toBeInTheDocument();
  });

  it('shows live provider milestones and working notes before the reply with no raw output', async () => {
    const turnId = 'mind-turn-live';
    const wake = event({ kind: 'mind.wake', turnId, eventId: 'wake-live', sequence: 1 });
    api.getPersistentMind.mockResolvedValue(response({
      state: { ...response().state, status: 'thinking', activeTurnId: turnId },
      events: [wake],
      cursor: '1:wake-live',
    }));
    renderTab();
    const toggle = await screen.findByRole('button', { name: /^Live turn activity/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const emit = (kind, sequence, data) => act(() => socket.emitServer('cos:mind:event', event({
      kind, turnId, eventId: `live-${sequence}`, sequence, data: { previousSequence: sequence - 1, ...data },
    })));
    emit('mind.model.progress', 2, { stage: 'starting', purpose: 'turn' });
    expect(toggle).toHaveTextContent('Waiting for model output');
    emit('mind.model.progress', 3, { stage: 'reasoning', displayText: 'private-provider-payload' });
    expect(toggle).toHaveTextContent('Model is reasoning');
    emit('mind.model.progress', 4, { stage: 'output' });
    expect(toggle).toHaveTextContent('Provider output is arriving');
    expect(screen.queryByText('private-provider-payload')).not.toBeInTheDocument();
    emit('mind.working-note', 5, { displayText: 'I will check the source.' });
    expect(screen.getByText('I will check the source.')).toBeVisible();
    await userEvent.setup().click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    emit('mind.capability.request', 6, { displayText: 'Requested a read' });
    emit('mind.reply', 7, { displayText: 'Here is what I found.' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const log = screen.getByRole('log', { name: 'Persistent mind conversation' });
    expect(log).toHaveAttribute('aria-live', 'polite');
    expect(log).toHaveAttribute('aria-relevant', 'additions');
    expect(within(log).getByRole('button', { name: /Chief of Staff.*Here is what I found\./ })).toBeVisible();
  });

  it('keeps the trajectory rollup recap out of the conversation until Activity is on', async () => {
    api.getPersistentMind.mockResolvedValue(response({ events: [
      event({ eventId: 'summary-1', kind: 'mind.summary', sequence: 2, data: { summaryText: 'Earlier I confirmed the provider switch and queued follow-up wakes.' } }),
      event({ eventId: 'reply-1', kind: 'mind.reply', turnId: 'mind-turn-1', sequence: 3, data: { displayText: 'Here is the recommendation.' } }),
    ] }));
    renderTab();

    expect(await screen.findByText('Here is the recommendation.')).toBeInTheDocument();
    expect(screen.queryByText(/Earlier I confirmed the provider switch/)).not.toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole('checkbox', { name: 'Extra history' }));
    expect(await screen.findByText(/Earlier I confirmed the provider switch/)).toBeInTheDocument();
  });

  it('shows a typing indicator in the chat header while the mind is thinking', async () => {
    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: true, started: true, status: 'thinking', pauseReason: null, activeTurnId: 'mind-turn-1' },
    }));
    renderTab();

    const typingIndicator = await screen.findByRole('status', { name: 'Chief of Staff is typing' });
    expect(typingIndicator).toHaveAttribute('data-testid', 'mind-typing-indicator');
    expect(typingIndicator.querySelectorAll('[aria-hidden="true"]')).toHaveLength(3);
    expect(within(screen.getByTestId('mind-chat')).queryByText('Thinking…')).not.toBeInTheDocument();
  });

  const thinkingRuntime = (inference = {}, usageLimitRetryAt = null) => ({
    observedAt: '2026-08-27T12:02:40.000Z',
    usageLimitRetryAt,
    inference: {
      active: true,
      turnId: 'mind-turn-1',
      startedAt: '2026-08-27T12:00:00.000Z',
      heartbeatAt: '2026-08-27T12:02:35.000Z',
      elapsedMs: 160_000,
      heartbeatAgeMs: 5_000,
      heartbeatStale: false,
      providerId: 'ollama',
      model: 'demo-model',
      residency: { status: 'loaded', backend: 'ollama', loaded: true, memoryBytes: 2 * 1024 ** 3 },
      ...inference,
    },
    context: { chars: 12000, maxChars: 32000, approximateTokens: 3000, summaryState: 'ready', memoryCount: 4 },
    system: {
      memory: { total: 8 * 1024 ** 3, used: 4 * 1024 ** 3, free: 4 * 1024 ** 3, usagePercent: 50 },
      process: { rss: 256 * 1024 ** 2, heapUsed: 64 * 1024 ** 2, heapTotal: 128 * 1024 ** 2 },
      cpu: { cores: 8, loadAvg1m: 1.25 },
    },
  });

  it('shows elapsed think time, heartbeat freshness, and the current stage while a turn runs', async () => {
    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: true, started: true, status: 'thinking', pauseReason: null, activeTurnId: 'mind-turn-1' },
      events: [
        event(),
        { ...event({ eventId: 'mind-wake:1', kind: 'mind.wake', turnId: 'mind-turn-1', sequence: 2, data: {} }) },
        { ...event({ eventId: 'mind-model-request:1', kind: 'mind.model.request', turnId: 'mind-turn-1', sequence: 3, data: {} }) },
      ],
    }));
    api.getPersistentMindRuntime.mockResolvedValue(thinkingRuntime());
    renderTab();

    const indicator = await screen.findByTestId('mind-typing-indicator');
    expect(indicator).toHaveTextContent('Waiting on the model · 2m 40s · heartbeat 5s ago · model loaded');
    // The announcement excludes durations so ticks do not repeat the stage.
    expect(indicator).toHaveAccessibleName('Chief of Staff is typing — Waiting on the model');
    expect(await screen.findByTestId('mind-turn-progress-detail'))
      .toHaveTextContent('2m 40s · heartbeat 5s ago · model loaded');
  });

  it('ticks elapsed time locally and coalesces telemetry reads to turn transitions', async () => {
    const view = renderTab();
    await screen.findByText('Review the next bounded slice.');
    vi.useFakeTimers();
    try {
      const thinking = { ...response().state, status: 'thinking', activeTurnId: 'mind-turn-1' };
      api.getPersistentMindRuntime.mockResolvedValue(thinkingRuntime());
      await act(async () => socket.emitServer('cos:mind:status', thinking));
      expect(screen.getByTestId('mind-typing-indicator')).toHaveTextContent('2m 40s');
      expect(api.getPersistentMindRuntime).toHaveBeenCalledTimes(2);
      expect(api.getPersistentMind).toHaveBeenCalledTimes(1);
      expect(api.getPersistentMindVisibility).toHaveBeenCalledTimes(1);

      await act(async () => {
        socket.emitServer('cos:mind:status', { ...thinking, queuedMessageCount: 1 });
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(screen.getByTestId('mind-typing-indicator')).toHaveTextContent('2m 45s');
      expect(api.getPersistentMindRuntime).toHaveBeenCalledTimes(2);

      const activeRoute = { providerId: 'ollama', model: 'local-alternate', effort: null };
      await act(async () => socket.emitServer('cos:mind:status', { ...thinking, activeRoute }));
      expect(api.getPersistentMindRuntime).toHaveBeenCalledTimes(3);
      expect(api.getPersistentMind).toHaveBeenCalledTimes(1);
      await act(async () => socket.emitServer('cos:mind:status', { ...thinking, activeRoute: { ...activeRoute } }));
      expect(api.getPersistentMindRuntime).toHaveBeenCalledTimes(3);

      await act(async () => socket.emitServer('cos:mind:status', response().state));
      expect(screen.queryByTestId('mind-typing-indicator')).not.toBeInTheDocument();
      expect(api.getPersistentMindRuntime).toHaveBeenCalledTimes(4);
      expect(api.getPersistentMindVisibility).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('renders a stale heartbeat as a stalled state rather than the normal thinking dots', async () => {
    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: true, started: true, status: 'thinking', pauseReason: null, activeTurnId: 'mind-turn-1' },
    }));
    api.getPersistentMindRuntime.mockResolvedValue(thinkingRuntime({ heartbeatAgeMs: 190_000, heartbeatStale: true }));
    renderTab();

    const stalled = await screen.findByTestId('mind-turn-indicator');
    expect(stalled).toHaveTextContent(/Stalled, checking…/);
    expect(stalled).toHaveTextContent(/no heartbeat for 3m 10s/);
    expect(screen.queryByTestId('mind-typing-indicator')).not.toBeInTheDocument();
    expect(await screen.findByTestId('mind-thought-status')).toHaveAttribute('data-phase', 'stalled');
  });

  it('renders a quota block with its retry time inline instead of an indefinite thinking state', async () => {
    api.getPersistentMind.mockResolvedValue(response({
      state: {
        enabled: true,
        started: true,
        status: 'paused',
        usageLimited: true,
        pauseReason: 'Provider usage limit reached',
        activeTurnId: null,
        nextEligibleWakeAt: null,
      },
    }));
    api.getPersistentMindRuntime.mockResolvedValue(thinkingRuntime({
      active: false,
      turnId: null,
      // +12m30s: `timeUntil` floors, so a flat 12m would race the test clock
      // down to "11m" and flake.
    }, new Date(Date.now() + 12 * 60_000 + 30_000).toISOString()));
    renderTab();

    const blocked = await screen.findByTestId('mind-turn-indicator');
    expect(blocked).toHaveTextContent(/Provider usage limit reached/);
    expect(blocked).toHaveTextContent(/retry in 12m/);
    expect(screen.queryByTestId('mind-typing-indicator')).not.toBeInTheDocument();
    expect(await screen.findByText(/the mind retries on its own/)).toBeInTheDocument();
  });

  it('names a stopped local runtime and links where to start it while a wake is held', async () => {
    const pauseReason = 'Waiting for the local model runtime: Splash is not serving its model catalog. Start Splash to continue.';
    api.getPersistentMind.mockResolvedValue(response({
      state: {
        enabled: true,
        started: true,
        status: 'paused',
        pauseReason,
        localRuntimeWait: { runtime: 'Splash', manageUrl: '/models/llms-runtimes/splash' },
        activeTurnId: null,
      },
    }));
    renderTab();

    const actions = await screen.findByTestId('mind-local-runtime-wait-actions');
    expect(within(actions).getByRole('link', { name: 'Start Splash' })).toHaveAttribute('href', '/models/llms-runtimes/splash');
    expect(screen.getByText(pauseReason)).toBeInTheDocument();
  });

  it('never renders raw provider reasoning in the live progress readout', async () => {
    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: true, started: true, status: 'thinking', pauseReason: null, activeTurnId: 'mind-turn-1' },
    }));
    api.getPersistentMindRuntime.mockResolvedValue(thinkingRuntime({
      // A payload a future runtime change might carry: the progress readout must
      // stay a function of status enums and durations, never of model text.
      reasoning: 'SECRET-CHAIN-OF-THOUGHT',
      residency: { status: 'loaded', backend: 'ollama', loaded: true, memoryBytes: 2 * 1024 ** 3, note: 'SECRET-CHAIN-OF-THOUGHT' },
    }));
    renderTab();

    await screen.findByTestId('mind-typing-indicator');
    expect(screen.queryByText(/SECRET-CHAIN-OF-THOUGHT/)).not.toBeInTheDocument();
  });

  it('animates active thought status and shows context, system, and loaded-model telemetry', async () => {
    const user = userEvent.setup();
    api.getPersistentMind.mockResolvedValue(response({
      state: { enabled: true, started: true, status: 'thinking', pauseReason: null, activeTurnId: 'mind-turn-1' },
    }));
    api.getPersistentMindRuntime.mockResolvedValue({
      observedAt: '2026-08-27T12:00:00.000Z',
      inference: {
        active: true,
        turnId: 'mind-turn-1',
        providerId: 'ollama',
        model: 'demo-model',
        residency: { status: 'loaded', backend: 'ollama', loaded: true, memoryBytes: 2 * 1024 ** 3 },
      },
      context: { chars: 12000, maxChars: 32000, approximateTokens: 3000, summaryState: 'ready', memoryCount: 4 },
      system: {
        memory: { total: 8 * 1024 ** 3, used: 4 * 1024 ** 3, free: 4 * 1024 ** 3, usagePercent: 50 },
        process: { rss: 256 * 1024 ** 2, heapUsed: 64 * 1024 ** 2, heapTotal: 128 * 1024 ** 2 },
        cpu: { cores: 8, loadAvg1m: 1.25 },
      },
    });
    renderTab();

    const thoughtStatus = await screen.findByTestId('mind-thought-status');
    expect(thoughtStatus).toHaveTextContent('Thinking with demo-model');
    expect(thoughtStatus).toHaveAttribute('aria-busy', 'true');
    expect(thoughtStatus.querySelector('.animate-pulse')).toBeInTheDocument();
    const contextTile = screen.getByRole('button', { name: 'Context ~3,000 tokens 12,000 characters' });
    await user.click(contextTile);
    await user.click(await screen.findByRole('tab', { name: 'Inspect context' }));
    expect(screen.getByText('4 GB / 8 GB')).toBeInTheDocument();
    // The active turn no longer hides residency behind a bare "Running now" —
    // a cold local model that has not finished loading must read differently.
    expect(screen.getAllByText('Running now · loaded in memory').length).toBeGreaterThan(0);
    expect(screen.getByText(/ollama · 2 GB/)).toBeInTheDocument();
  });

  it('loads the editable effective context from the URL-backed context view', async () => {
    renderTab('/cos/mind?view=context');
    expect(screen.getByRole('tab', { name: 'Context' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'Memory' })).not.toBeInTheDocument();
    const user = userEvent.setup();
    const tablist = await screen.findByRole('tablist', { name: 'Mind context sections' });
    const assertPanel = (name) => {
      const tab = within(tablist).getByRole('tab', { name, selected: true });
      const panel = screen.getByRole('tabpanel', { name });
      expect(tab).toHaveAttribute('aria-controls', panel.id);
      expect(panel).toHaveAttribute('aria-labelledby', tab.id);
      return panel;
    };
    const rolePanel = assertPanel('Role & playbook');
    expect(within(rolePanel).getByRole('heading', { name: 'What do you want Mind to do?' })).toBeInTheDocument();
    expect(screen.queryByText('# Effective context')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Mind context sections' })).not.toBeInTheDocument();
    act(() => within(tablist).getByRole('tab', { name: 'Role & playbook' }).focus());
    await user.keyboard('{ArrowRight}');
    expect(within(tablist).getByRole('tab', { name: 'Identity' })).toHaveFocus();
    expect(within(assertPanel('Identity')).getByRole('textbox', { name: 'Identity' })).toHaveValue('Resident mind');
    await user.click(within(tablist).getByRole('tab', { name: 'Inspect context' }));
    expect(within(assertPanel('Inspect context')).getByText('# Effective context')).toBeInTheDocument();
    expect(api.getPersistentMindContext).toHaveBeenCalledWith(expect.objectContaining({ silent: true }));
  });

  it('keeps conversation central while exposing created and accessible memories', async () => {
    api.getPersistentMindContext.mockResolvedValue({
      prompt: { schemaVersion: 1, identity: 'Resident mind', instructions: 'Stay grounded.' },
      preview: { text: '# Effective context', chars: 19, approximateTokens: 5, summaryState: 'ready' },
      memories: [{ id: 'memory-1', content: 'Prefer bounded delivery.', summary: 'Delivery preference', type: 'preference', category: 'workflow', tags: [], importance: 0.8 }],
      rollups: [],
      harness: null,
    });
    renderTab('/cos/mind?panel=memories');

    expect(screen.getByTestId('mind-chat')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Memories' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('heading', { name: 'Curated memories' })).toBeInTheDocument();
    expect(screen.getByText('Delivery preference')).toBeInTheDocument();
  });

  it('shares one context read across Context and Memories and mounts reflection only in Context', async () => {
    const user = userEvent.setup();
    renderTab('/cos/mind?panel=context&contextView=inspect');

    expect(await screen.findByRole('heading', { name: 'Memory reflection' })).toBeInTheDocument();
    expect(api.getPersistentMindContext).toHaveBeenCalledTimes(1);
    // The reflection panel's heading renders before its fetch effect runs.
    await vi.waitFor(() => expect(api.getPersistentMindReflection).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('tab', { name: 'Memories' }));
    expect(await screen.findByRole('heading', { name: 'Curated memories' })).toBeInTheDocument();
    expect(document.querySelector('#mind-reflection-heading')).toBeNull();
    expect(api.getPersistentMindContext).toHaveBeenCalledTimes(1);
    expect(api.getPersistentMindReflection).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('tab', { name: 'Context' }));
    expect(await screen.findByRole('heading', { name: 'Memory reflection' })).toBeInTheDocument();
    expect(document.querySelectorAll('#mind-reflection-heading')).toHaveLength(1);
    expect(api.getPersistentMindContext).toHaveBeenCalledTimes(1);
  });

  it('shows current memory content and protection read-only across socket updates', async () => {
    const user = userEvent.setup();
    let memory = { id: 'example-memory', content: 'Initial content.', summary: 'Example record', type: 'fact', category: 'other', tags: [], protection: 'standard' };
    api.getPersistentMindContext.mockImplementation(async () => ({ memories: [memory], preview: {} }));
    renderTab('/cos/mind?panel=memories');
    await user.click(await screen.findByText('Example record'));
    const details = screen.getByText('Example record').closest('details');
    expect(within(details).getByText('Initial content.')).toBeVisible();
    expect(within(details).queryByRole('textbox')).toBeNull();
    expect(within(details).queryByRole('combobox')).toBeNull();
    memory = { ...memory, content: 'Updated by the mind.', protection: 'important' };
    await act(async () => socket.emitServer('cos:memory:updated', { id: memory.id }));
    expect(await within(details).findByText('Updated by the mind.')).toBeVisible();
    expect(within(details).getByText('Important · Protected')).toBeVisible();
  });

  it('resets unsaved context drafts across panels and allows dismissal when idle', async () => {
    const user = userEvent.setup();
    renderTab('/cos/mind?panel=context&contextView=identity');

    const identity = await screen.findByRole('textbox', { name: 'Identity' });
    await user.clear(identity);
    await user.type(identity, 'Unsaved operating identity');
    expect(screen.getByRole('textbox', { name: 'Identity' })).toHaveValue('Unsaved operating identity');
    await user.click(screen.getByRole('tab', { name: 'Memories' }));
    await user.click(screen.getByRole('tab', { name: 'Context' }));
    expect(await screen.findByRole('textbox', { name: 'Identity' })).toHaveValue('Resident mind');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Mind workspace' })).not.toBeInTheDocument();
  });

  it('refreshes the effective context after a memory is created', async () => {
    const user = userEvent.setup();
    api.getPersistentMindContext.mockImplementation(() => Promise.resolve({
      prompt: { schemaVersion: 1, identity: 'Resident mind', instructions: 'Stay grounded.' },
      preview: {
        text: api.getPersistentMindContext.mock.calls.length > 1 ? '# Context with new memory' : '# Original context',
        chars: 24,
        approximateTokens: 6,
        summaryState: 'ready',
      },
      memories: [],
      rollups: [],
      harness: null,
    }));
    renderTab('/cos/mind?panel=memories');

    await user.type(await screen.findByLabelText('Add a durable memory'), 'A newly curated fact');
    await user.click(screen.getByRole('button', { name: 'Add memory' }));
    await waitFor(() => expect(api.getPersistentMindContext).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole('tab', { name: 'Context' }));

    await user.click(await screen.findByRole('tab', { name: 'Inspect context' }));
    expect(await screen.findByText('# Context with new memory')).toBeInTheDocument();
  });

  it('shows the active-call chip from a broadcast state even when this tab is not the call host, and hangs it up', async () => {
    renderTab();
    await screen.findByText('Review the next bounded slice.');
    expect(screen.queryByText('On a FaceTime Audio call')).not.toBeInTheDocument();

    await act(async () => {
      socket.emitServer('voice:call:state', { state: 'listening', active: true, hostAttached: true, turns: 2 });
    });
    expect(await screen.findByText('On a FaceTime Audio call')).toBeInTheDocument();
    expect(screen.getByText('2 turns so far.')).toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole('button', { name: /Hang up/ }));
    expect(socket.emit).toHaveBeenCalledWith('voice:call:hangup');

    await act(async () => {
      socket.emitServer('voice:call:state', { state: 'idle', active: false, hostAttached: false, turns: 0 });
    });
    expect(screen.queryByText('On a FaceTime Audio call')).not.toBeInTheDocument();
  });

  it('ignores an errored call-state broadcast rather than showing a stale chip', async () => {
    renderTab();
    await screen.findByText('Review the next bounded slice.');

    await act(async () => {
      socket.emitServer('voice:call:state', { error: 'host-taken', active: false, hostAttached: false, state: 'idle' });
    });
    expect(screen.queryByText('On a FaceTime Audio call')).not.toBeInTheDocument();
  });
});

describe('MindTab async lifecycle and socket sync', () => {
  const turnEvent = (kind) => ({ eventId: `evt-${kind}`, sequence: 9, kind, at: '2026-08-26T12:05:00.000Z', data: {} });

  it('refreshes the open context drawer on config changes and turn or continuation events only', async () => {
    renderTab('/cos/mind?panel=context');
    await screen.findByRole('tab', { name: 'Inspect context' });
    await waitFor(() => expect(api.getPersistentMindContext).toHaveBeenCalledTimes(1));

    act(() => socket.emitServer('cos:mind:event', turnEvent('mind.reply')));
    await act(async () => {});
    expect(api.getPersistentMindContext).toHaveBeenCalledTimes(1);

    act(() => socket.emitServer('cos:config:changed', {}));
    await waitFor(() => expect(api.getPersistentMindContext).toHaveBeenCalledTimes(2));
    act(() => socket.emitServer('cos:mind:event', turnEvent('mind.turn.completed')));
    await waitFor(() => expect(api.getPersistentMindContext).toHaveBeenCalledTimes(3));
    act(() => socket.emitServer('cos:mind:event', turnEvent('mind.continuation.updated')));
    await waitFor(() => expect(api.getPersistentMindContext).toHaveBeenCalledTimes(4));
  });

  it('does not delete an attachment while its message is being sent', async () => {
    const user = userEvent.setup();
    const send = Promise.withResolvers();
    api.sendPersistentMindMessage.mockReturnValueOnce(send.promise);
    renderTab();
    await screen.findByText('Review the next bounded slice.');
    await user.upload(screen.getByLabelText('Attach images'), new File(['png'], 'diagram.png', { type: 'image/png' }));
    const remove = await screen.findByRole('button', { name: 'Remove diagram.png' });
    // Both clicks land before React commits `submitting`, so the button is not yet disabled.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
      fireEvent.click(remove);
    });
    expect(api.sendPersistentMindMessage).toHaveBeenCalledTimes(1);
    expect(api.deletePersistentMindAttachment).not.toHaveBeenCalled();
    await act(async () => send.resolve({ success: true }));
  });

  it('does not touch the preset route or state when the tab unmounts mid-send', async () => {
    const send = Promise.withResolvers();
    api.sendPersistentMindMessage.mockReturnValueOnce(send.promise);
    const view = renderTab();
    await screen.findByText('Review the next bounded slice.');
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Hello' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send message' })); });
    view.unmount();
    const loads = api.getPersistentMind.mock.calls.length;
    await act(async () => send.resolve({ success: true }));
    expect(api.getPersistentMind.mock.calls.length).toBe(loads);
  });
});
