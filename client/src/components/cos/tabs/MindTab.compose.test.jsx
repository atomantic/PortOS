import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, RouterProvider, createMemoryRouter } from '../../../lib/router/index.js';
import { findEnabledByRole } from '../../../test/enabledBarrier.js';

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

  describe('unsaved-changes guard', () => {
    const renderRouted = async () => {
      const router = createMemoryRouter([
        { path: '/cos/mind', element: <MindTab /> },
        { path: '/elsewhere', element: <div>elsewhere</div> },
      ], { initialEntries: ['/cos/mind'] });
      render(<RouterProvider router={router} />);
      await screen.findByText('Review the next bounded slice.');
      return router;
    };

    it('lets a clean tab leave without asking', async () => {
      const router = await renderRouted();
      await act(async () => { await router.navigate('/elsewhere'); });
      expect(router.state.location.pathname).toBe('/elsewhere');
    });

    it('parks navigation behind the shared confirm while a message is typed, and arms beforeunload only then', async () => {
      const router = await renderRouted();
      const armed = () => {
        const probe = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(probe);
        return probe.defaultPrevented;
      };
      expect(armed()).toBe(false);
      fireEvent.change(await screen.findByLabelText('Message'), { target: { value: 'half-written' } });
      expect(armed()).toBe(true);
      await act(async () => { await router.navigate('/elsewhere'); });
      expect(router.state.location.pathname).toBe('/cos/mind');
      expect(screen.getByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      expect(screen.queryByRole('button', { name: 'Keep editing' })).toBeNull();
      await act(async () => { await router.navigate('/elsewhere'); });
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      await waitFor(() => expect(router.state.location.pathname).toBe('/elsewhere'));
    });

    it('treats whitespace-only text as clean', async () => {
      const router = await renderRouted();
      fireEvent.change(await screen.findByLabelText('Message'), { target: { value: '   ' } });
      await act(async () => { await router.navigate('/elsewhere'); });
      expect(router.state.location.pathname).toBe('/elsewhere');
    });

    it('parks navigation while a maintainer draft is dirty', async () => {
      api.getPersistentMindMaintainer.mockResolvedValue({
        role: { schemaVersion: 1, enabled: false, appIds: [], intervalMinutes: 60 },
        apps: [], availableApps: [], prerequisites: [], instructions: '',
      });
      const router = createMemoryRouter([
        { path: '/cos/mind', element: <MindTab /> },
        { path: '/elsewhere', element: <div>elsewhere</div> },
      ], { initialEntries: ['/cos/mind?panel=context'] });
      render(<RouterProvider router={router} />);
      fireEvent.click(await screen.findByLabelText('Enable maintainer role on this instance'));
      await act(async () => { await router.navigate('/elsewhere'); });
      expect(router.state.location.pathname).toBe('/cos/mind');
      expect(screen.getByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
    });
  });
});
