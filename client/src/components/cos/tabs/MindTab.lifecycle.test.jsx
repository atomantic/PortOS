import { api, socket, localLlm, event, response, renderTab } from './MindTab.testFixtures.jsx';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { buildResendPayloadsByTurn } from '../mind/MindTrajectoryFeed.jsx';
import { safeMessageImages } from './MindPanelParts.jsx';
import * as mindTurnProgress from '../../../lib/mindTurnProgress.js';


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
    // Await the lazy-loaded Inspect panel: the original single file only passed
    // because earlier tests had already warmed that chunk.
    expect(await screen.findByText('4 GB / 8 GB')).toBeInTheDocument();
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
    // The heading renders before the panel's read settles. Wait for the result here and
    // below, or a slow read updates state outside act.
    expect(await screen.findByText('No eligible memory awaiting reflection.')).toBeInTheDocument();
    expect(api.getPersistentMindReflection).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('tab', { name: 'Memories' }));
    expect(await screen.findByRole('heading', { name: 'Curated memories' })).toBeInTheDocument();
    expect(document.querySelector('#mind-reflection-heading')).toBeNull();
    expect(api.getPersistentMindContext).toHaveBeenCalledTimes(1);
    expect(api.getPersistentMindReflection).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('tab', { name: 'Context' }));
    expect(await screen.findByRole('heading', { name: 'Memory reflection' })).toBeInTheDocument();
    expect(document.querySelectorAll('#mind-reflection-heading')).toHaveLength(1);
    expect(await screen.findByText('No eligible memory awaiting reflection.')).toBeInTheDocument();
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

  it('shows a Resend affordance for a denied turn with requiresResubmission and fills the composer without sending', async () => {
    const user = userEvent.setup();
    api.getPersistentMind.mockResolvedValueOnce(response({
      events: [
        event({ eventId: 'msg-1', sequence: 1, kind: 'mind.message.accepted', data: { messageId: 'm1', displayText: 'Please retry this prompt' } }),
        event({ eventId: 'wake-1', sequence: 2, kind: 'mind.wake', turnId: 'turn-denied', data: { messageIds: ['m1'] } }),
        event({ eventId: 'fail-1', sequence: 3, kind: 'mind.failed', turnId: 'turn-denied', data: { status: 'degraded', error: 'Route revoked', requiresResubmission: true } }),
      ],
    }));
    renderTab();
    expect(await screen.findByText('Not sent. The Mind will not retry this on its own.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Resend' }));
    const input = screen.getByLabelText('Message');
    expect(input).toHaveValue('Please retry this prompt');
    expect(input).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Resend' }));
    expect(input).toHaveValue('Please retry this prompt');
    await user.clear(input);
    await user.type(input, 'A new thought');
    await user.click(screen.getByRole('button', { name: 'Resend' }));
    expect(input).toHaveValue('A new thought\n\nPlease retry this prompt');
    expect(api.sendPersistentMindMessage).not.toHaveBeenCalled();
  });

  it('shows failed wake count and next retry time when failureCount > 0 and hides it at 0', async () => {
    const nextEligibleWakeAt = '2026-08-25T12:30:00.000Z';
    api.getPersistentMind.mockResolvedValueOnce(response({
      state: { ...response().state, failureCount: 3, nextEligibleWakeAt },
    }));
    const first = renderTab();
    const badge = await screen.findByTestId('mind-failure-count');
    expect(badge).toHaveTextContent('3 failed wakes');
    expect(badge).toHaveTextContent('Next retry');
    expect(badge.querySelector('time')).toHaveAttribute('dateTime', nextEligibleWakeAt);
    first.unmount();

    api.getPersistentMind.mockResolvedValueOnce(response({
      state: { ...response().state, failureCount: 0, nextEligibleWakeAt: null },
    }));
    renderTab();
    await screen.findByText('Mind state');
    expect(screen.queryByTestId('mind-failure-count')).not.toBeInTheDocument();
  });

  it('updates live elapsed badges at 1Hz without re-rendering MindWorkspaceDrawers or historical MindTurnActivity rows', async () => {
    const events = [];
    let seq = 1;
    for (let i = 0; i < 20; i += 1) {
      const turnId = `hist-turn-${i}`;
      events.push(
        event({ eventId: `msg-${i}`, sequence: seq++, kind: 'mind.message.accepted', turnId: null, data: { messageId: `m-${i}`, displayText: `Prompt ${i}` } }),
        event({ eventId: `wake-${i}`, sequence: seq++, kind: 'mind.wake', turnId, at: '2026-08-26T12:00:00.000Z', data: { messageIds: [`m-${i}`] } }),
        event({ eventId: `done-${i}`, sequence: seq++, kind: 'mind.turn.completed', turnId, at: '2026-08-26T12:00:10.000Z', data: { elapsedMs: 10_000, summaryText: `Completed ${i}` } }),
      );
    }
    const activeTurnId = 'live-turn-1';
    events.push(
      event({ eventId: 'wake-live', sequence: seq++, kind: 'mind.wake', turnId: activeTurnId, at: '2026-08-26T12:10:00.000Z', data: {} }),
      event({ eventId: 'req-live', sequence: seq++, kind: 'mind.model.request', turnId: activeTurnId, at: '2026-08-26T12:10:01.000Z', data: {} }),
    );

    api.getPersistentMind.mockResolvedValue(response({
      state: { ...response().state, status: 'thinking', activeTurnId },
      events,
    }));
    api.getPersistentMindRuntime.mockResolvedValue({
      observedAt: '2026-08-27T12:02:40.000Z',
      inference: {
        active: true,
        turnId: activeTurnId,
        elapsedMs: 160_000,
        heartbeatAgeMs: 5_000,
        heartbeatStale: false,
        providerId: 'ollama',
        model: 'demo-model',
        residency: { status: 'loaded', backend: 'ollama', loaded: true },
      },
      context: { chars: 12000, maxChars: 32000, approximateTokens: 3000, summaryState: 'ready', memoryCount: 4 },
      system: {
        memory: { total: 8 * 1024 ** 3, used: 4 * 1024 ** 3, free: 4 * 1024 ** 3, usagePercent: 50 },
        process: { rss: 256 * 1024 ** 2, heapUsed: 64 * 1024 ** 2, heapTotal: 128 * 1024 ** 2 },
        cpu: { cores: 8, loadAvg1m: 1.25 },
      },
    });

    vi.useFakeTimers();
    const describeSpy = vi.spyOn(mindTurnProgress, 'describeMindTurnProgress');
    const runtimeSpy = vi.spyOn(mindTurnProgress, 'mindTurnActivityRuntimeMs');
    const view = renderTab('/cos/mind?panel=context');
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId('mind-typing-indicator')).toHaveTextContent('2m 40s');
      expect(screen.getByTestId('mind-thought-status')).toHaveTextContent('2m 40s');
      expect(screen.getByTestId('mind-turn-progress-detail')).toHaveTextContent('2m 40s');
      const liveToggle = screen.getByRole('button', { name: /^Live turn activity/, hidden: true });
      expect(within(liveToggle).getByTestId('mind-turn-runtime')).toHaveTextContent('2m 40s');

      describeSpy.mockClear();
      runtimeSpy.mockClear();

      for (let tick = 0; tick < 5; tick += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_000);
        });
      }

      expect(screen.getByTestId('mind-typing-indicator')).toHaveTextContent('2m 45s');
      expect(screen.getByTestId('mind-thought-status')).toHaveTextContent('2m 45s');
      expect(screen.getByTestId('mind-turn-progress-detail')).toHaveTextContent('2m 45s');
      expect(within(liveToggle).getByTestId('mind-turn-runtime')).toHaveTextContent('2m 45s');

      // Root MindTab (and therefore MindWorkspaceDrawers) did not re-render on ticks.
      expect(describeSpy).not.toHaveBeenCalled();
      // Only the 1 active MindTurnActivity re-rendered on the 5 ticks; none of the 20 historical rows did.
      expect(runtimeSpy).toHaveBeenCalledTimes(5);
    } finally {
      describeSpy.mockRestore();
      runtimeSpy.mockRestore();
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('precomputes resend payloads in O(N) with exact parity across byTurn, byWake, and prior-message fallbacks', () => {
    const referenceFindResendPayload = (allEvents, turnId, activity) => {
      const byTurn = allEvents.find((e) => e.turnId === turnId && e.kind === 'mind.message.accepted');
      const wake = activity.find((e) => e.kind === 'mind.wake');
      const wakeMessageIds = Array.isArray(wake?.data?.messageIds) ? new Set(wake.data.messageIds) : null;
      const byWake = wakeMessageIds
        ? allEvents.find((e) => e.kind === 'mind.message.accepted' && wakeMessageIds.has(e.data?.messageId))
        : null;
      const source = byTurn || byWake || (() => {
        const firstTurnIdx = allEvents.findIndex((e) => e.turnId === turnId);
        const limit = firstTurnIdx === -1 ? allEvents.length : firstTurnIdx;
        for (let i = limit - 1; i >= 0; i -= 1) {
          if (allEvents[i]?.kind === 'mind.message.accepted') return allEvents[i];
        }
        return null;
      })();
      if (!source) return null;
      const text = typeof source.data?.displayText === 'string' ? source.data.displayText : '';
      return { text, images: safeMessageImages(source) };
    };

    const validImage = { attachmentId: 'att-1', path: '/api/screenshots/a.png', originalName: 'a.png' };
    const events = [
      // Turn with no prior message at all -> null
      { eventId: 'w0', kind: 'mind.wake', turnId: 't-none', data: {} },
      // Multi-messageId wake where messageIds are listed out of order -> earliest event index wins
      { eventId: 'm1', kind: 'mind.message.accepted', turnId: null, data: { messageId: 'id-1', displayText: 'First accepted', images: [validImage] } },
      { eventId: 'm2', kind: 'mind.message.accepted', turnId: null, data: { messageId: 'id-2', displayText: 'Second accepted' } },
      { eventId: 'w-multi', kind: 'mind.wake', turnId: 't-wake-multi', data: { messageIds: ['id-2', 'id-1'] } },
      // Fallback to latest prior accepted message before the turn starts
      { eventId: 'w-prior', kind: 'mind.wake', turnId: 't-prior', data: { messageIds: ['missing-id'] } },
      // Direct byTurn match takes precedence over wake and prior
      { eventId: 'w-direct', kind: 'mind.wake', turnId: 't-direct', data: { messageIds: ['id-1'] } },
      { eventId: 'm-direct', kind: 'mind.message.accepted', turnId: 't-direct', data: { messageId: 'id-direct', displayText: 'Direct turn message' } },
    ];

    const indexed = buildResendPayloadsByTurn(events);
    for (const turnId of ['t-none', 't-wake-multi', 't-prior', 't-direct']) {
      const activity = events.filter((e) => e.turnId === turnId && e.kind !== 'mind.message.accepted');
      expect(indexed.get(turnId)).toEqual(referenceFindResendPayload(events, turnId, activity));
    }
    expect(indexed.get('t-none')).toBeNull();
    expect(indexed.get('t-wake-multi')).toEqual({ text: 'First accepted', images: [validImage] });
    expect(indexed.get('t-prior')).toEqual({ text: 'Second accepted', images: [] });
    expect(indexed.get('t-direct')).toEqual({ text: 'Direct turn message', images: [] });
  });
});
