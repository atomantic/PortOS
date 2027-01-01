import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter, Routes, Route, useNavigate } from '../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../components/meatspace/post/RenderPracticeOffer.jsx';

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(() => Promise.resolve({ features: [] })),
  getPostStats: vi.fn(() => Promise.resolve({ completedToday: true })),
  reportPostFunnelStep: vi.fn(),
}));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));

// Deferred-promise registry so a test can resolve A's load *after* navigating
// to B, reproducing the stale-result race the guard is meant to defeat.
const deferreds = {};
function makeDeferred(id) {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  deferreds[id] = { promise, resolve };
  return promise;
}

vi.mock('../services/apiApps.js', () => ({
  getApps: vi.fn().mockResolvedValue([]),
}));
vi.mock('../services/apiAgents.js', () => ({
  getFeatureAgent: vi.fn((id) => makeDeferred(id)),
  updateFeatureAgent: vi.fn(),
  startFeatureAgent: vi.fn(),
  pauseFeatureAgent: vi.fn(),
  resumeFeatureAgent: vi.fn(),
  stopFeatureAgent: vi.fn(),
  triggerFeatureAgent: vi.fn(),
}));

vi.mock('../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn() },
}));

const overviewProps = vi.hoisted(() => ({ current: null }));
vi.mock('../components/feature-agents/OverviewTab', () => ({
  default: (props) => { overviewProps.current = props; return null; },
}));
vi.mock('../hooks/useProviderModels', () => ({ default: () => ({ providers: [], activeProviderId: '' }) }));
vi.mock('../hooks/useCodeReviewDefaults', () => ({ useCodeReviewDefaults: () => ({ reviewers: [], usernames: [], optionalReviewers: [], reviewerMaxRounds: {} }) }));
vi.mock('../hooks/useReviewerModelOptions', () => ({
  default: () => ({ optionsByReviewer: {}, freeText: {}, unavailable: {}, loaded: true }),
}));
vi.mock('../services/apiLocalLlm', () => ({ getToolUseModels: vi.fn().mockResolvedValue({ models: [] }) }));
vi.mock('../components/feature-agents/RunsTab', () => ({ default: () => null }));
vi.mock('../components/feature-agents/OutputTab', () => ({ default: () => null }));
vi.mock('../components/feature-agents/GitTab', () => ({ default: () => null }));

import { getFeatureAgent, updateFeatureAgent, startFeatureAgent, stopFeatureAgent } from '../services/apiAgents.js';
import socket from '../services/socket';
import { getApps } from '../services/apiApps.js';
import FeatureAgentDetail from './FeatureAgentDetail';

function Harness() {
  const navigate = useNavigate();
  return (
    <>
      <button onClick={() => navigate('/feature-agents/agent-b/overview')}>go-b</button>
      <Routes>
        <Route path="/feature-agents/:id/:tab" element={<FeatureAgentDetail />} />
      </Routes>
    </>
  );
}

describe('FeatureAgentDetail load race', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(deferreds)) delete deferreds[k];
  });

  it('keeps the create page available and offers Retry when managed apps fail to load', async () => {
    getApps.mockRejectedValueOnce(new Error('Apps unavailable'));
    render(
      <MemoryRouter initialEntries={['/feature-agents/create']}>
        <Routes>
          <Route path="/feature-agents/create" element={<FeatureAgentDetail />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load managed apps');
    expect(getApps).toHaveBeenLastCalledWith({ silent: true, view: 'nav' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('tabpanel')).toBeNull();
    expect(screen.getByRole('link', { name: 'Back to feature agents' })).toHaveAttribute('href', '/feature-agents');
  });

  it('ignores a stale A response that resolves after navigating A→B', async () => {
    render(
      <MemoryRouter initialEntries={['/feature-agents/agent-a/overview']}>
        <Harness />
      </MemoryRouter>,
    );
    await act(async () => {}); // the resource hook starts its read one microtask after mount

    // A's fetch is in flight; the loading skeleton is up.
    expect(getFeatureAgent).toHaveBeenCalledWith('agent-a', { silent: true });
    expect(screen.getByRole('status', { name: 'Loading agent' })).toBeInTheDocument();

    // Navigate A→B before A resolves.
    await act(async () => {
      screen.getByText('go-b').click();
    });
    await waitFor(() => expect(getFeatureAgent).toHaveBeenCalledWith('agent-b', { silent: true }));

    // Resolve A LATE — must be ignored (wrong agent must never show).
    await act(async () => {
      deferreds['agent-a'].resolve({ id: 'agent-a', name: 'Agent Alpha', appId: 'app1' });
    });
    expect(screen.queryByText('Agent Alpha')).not.toBeInTheDocument();

    // Resolve B — the current record is what renders.
    await act(async () => {
      deferreds['agent-b'].resolve({ id: 'agent-b', name: 'Agent Beta', appId: 'app2' });
    });
    await waitFor(() => expect(screen.getByText('Agent Beta')).toBeInTheDocument());
    expect(screen.queryByText('Agent Alpha')).not.toBeInTheDocument();
    const overviewTab = screen.getByRole('tab', { name: 'Overview', selected: true });
    expect(screen.getByRole('tabpanel', { name: 'Overview' })).toHaveAttribute('id', overviewTab.getAttribute('aria-controls'));
    fireEvent.click(screen.getByRole('tab', { name: 'Config' }));
    const configTab = screen.getByRole('tab', { name: 'Config', selected: true });
    const configPanel = screen.getByRole('tabpanel', { name: 'Config' });
    expect(configTab).toHaveAttribute('aria-controls', configPanel.id);
    expect(configPanel).toHaveAttribute('aria-labelledby', configTab.id);
  });

  it('shows the spinner (not the stale agent) immediately on A→B switch', async () => {
    render(
      <MemoryRouter initialEntries={['/feature-agents/agent-a/overview']}>
        <Harness />
      </MemoryRouter>,
    );
    await act(async () => {}); // the resource hook starts its read one microtask after mount
    await act(async () => {
      deferreds['agent-a'].resolve({ id: 'agent-a', name: 'Agent Alpha', appId: 'app1' });
    });
    await waitFor(() => expect(screen.getByText('Agent Alpha')).toBeInTheDocument());

    await act(async () => {
      screen.getByText('go-b').click();
    });
    // B is still loading — the old agent name must be gone, skeleton up.
    expect(screen.queryByText('Agent Alpha')).not.toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading agent' })).toBeInTheDocument();
  });

  it('offers Retry for a failed read instead of claiming the agent is gone', async () => {
    getFeatureAgent.mockImplementationOnce(() => Promise.reject(Object.assign(new Error('Server unavailable'), { status: 503 })));
    render(
      <MemoryRouter initialEntries={['/feature-agents/agent-a/overview']}>
        <Harness />
      </MemoryRouter>,
    );
    await act(async () => {}); // the resource hook starts its read one microtask after mount
    await waitFor(() => expect(screen.getByText('Couldn’t load this feature agent')).toBeInTheDocument());
    expect(screen.queryByText('Feature agent not found')).not.toBeInTheDocument();

    await act(async () => { screen.getByRole('button', { name: 'Retry' }).click(); });
    await act(async () => {
      deferreds['agent-a'].resolve({ id: 'agent-a', name: 'Agent Alpha', appId: 'app1' });
    });
    await waitFor(() => expect(screen.getByText('Agent Alpha')).toBeInTheDocument());
  });

  it('shows not-found when a refresh finds the shown agent deleted', async () => {
    render(
      <MemoryRouter initialEntries={['/feature-agents/agent-a/overview']}>
        <Harness />
      </MemoryRouter>,
    );
    await act(async () => {}); // the resource hook starts its read one microtask after mount
    await act(async () => {
      deferreds['agent-a'].resolve({ id: 'agent-a', name: 'Agent Alpha', appId: 'app1' });
    });
    await waitFor(() => expect(screen.getByText('Agent Alpha')).toBeInTheDocument());

    getFeatureAgent.mockImplementationOnce(() => Promise.reject(Object.assign(new Error('Feature agent not found'), { status: 404 })));
    const statusHandler = socket.on.mock.calls.find(([event]) => event === 'cos:feature-agent:status')[1];
    await act(async () => { statusHandler({ id: 'agent-a' }); });
    await waitFor(() => expect(screen.getByText('Feature agent not found')).toBeInTheDocument());
    expect(screen.queryByText('Agent Alpha')).not.toBeInTheDocument();
  });

  it('keeps dirty config edits across socket events and follows remote config again after saving', async () => {
    const agent = {
      id: 'agent-a', name: 'Agent Alpha', description: 'Maintain the app', appId: 'app1',
      persona: 'Original persona', goals: ['Original goal'],
      schedule: { mode: 'cron', cronExpression: '0 9 * * *' },
    };
    getApps.mockResolvedValueOnce([{ id: 'app1', name: 'Example App' }]);
    getFeatureAgent.mockResolvedValueOnce(agent);
    render(
      <MemoryRouter initialEntries={['/feature-agents/agent-a/config']}>
        <Harness />
      </MemoryRouter>,
    );

    const persona = await screen.findByLabelText('Persona (system prompt)');
    const goals = screen.getByLabelText('Goals (success criteria)');
    fireEvent.change(persona, { target: { value: 'Local persona' } });
    fireEvent.change(goals, { target: { value: 'Local goal\n  Another goal ' } });

    const emit = async (event, snapshot) => {
      getFeatureAgent.mockResolvedValueOnce(snapshot);
      const [, handler] = socket.on.mock.calls.find(([name]) => name === event);
      await act(async () => { handler({ id: agent.id }); });
    };

    await emit('cos:feature-agent:status', { ...agent, goals: [...agent.goals], status: 'active' });
    expect(persona).toHaveValue('Local persona');
    expect(goals).toHaveValue('Local goal\n  Another goal ');
    expect(screen.queryByText(/saved configuration changed/i)).not.toBeInTheDocument();

    await emit('cos:feature-agent:run-complete', { ...agent, persona: 'Remote persona', runCount: 1 });
    expect(screen.getByRole('status')).toHaveTextContent(/saved configuration changed/i);
    expect(persona).toHaveValue('Local persona');
    expect(goals).toHaveValue('Local goal\n  Another goal ');

    const saved = { ...agent, persona: 'Local persona', goals: ['Local goal', 'Another goal'] };
    updateFeatureAgent.mockResolvedValueOnce(saved);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save Config' })); });
    expect(updateFeatureAgent).toHaveBeenCalledWith(agent.id, expect.objectContaining({
      persona: saved.persona,
      goals: saved.goals,
    }));
    expect(screen.queryByText(/saved configuration changed/i)).not.toBeInTheDocument();

    await emit('cos:feature-agent:status', { ...saved, persona: 'Remote after save' });
    expect(persona).toHaveValue('Remote after save');
  });

  it('does not apply a lifecycle response for A after navigating to B', async () => {
    const agentA = { id: 'agent-a', name: 'Agent Alpha', appId: 'app1' };
    render(
      <MemoryRouter initialEntries={['/feature-agents/agent-a/overview']}>
        <Harness />
      </MemoryRouter>,
    );
    await act(async () => {}); // the resource hook starts its read one microtask after mount
    await act(async () => { deferreds['agent-a'].resolve(agentA); });
    await waitFor(() => expect(screen.getByText('Agent Alpha')).toBeInTheDocument());

    makeDeferred('start-a');
    startFeatureAgent.mockImplementationOnce(() => deferreds['start-a'].promise);
    let inFlight;
    await act(async () => { inFlight = overviewProps.current.onStart('agent-a'); });

    await act(async () => { screen.getByText('go-b').click(); });
    await waitFor(() => expect(getFeatureAgent).toHaveBeenCalledWith('agent-b', { silent: true }));
    await act(async () => { deferreds['agent-b'].resolve({ id: 'agent-b', name: 'Agent Beta', appId: 'app2' }); });
    await waitFor(() => expect(screen.getByText('Agent Beta')).toBeInTheDocument());

    await act(async () => {
      deferreds['start-a'].resolve({ ...agentA, status: 'active' });
      await inFlight;
    });
    expect(screen.getByText('Agent Beta')).toBeInTheDocument();
    expect(screen.queryByText('Agent Alpha')).not.toBeInTheDocument();
  });

  it('does not apply a Config save response for A after navigating to B', async () => {
    const agentA = { id: 'agent-a', name: 'Agent Alpha', description: 'Maintain the app', appId: 'app1', persona: 'Original persona', goals: ['Goal'], schedule: { mode: 'cron', cronExpression: '0 9 * * *' } };
    getApps.mockResolvedValueOnce([{ id: 'app1', name: 'Example App' }]);
    getFeatureAgent.mockResolvedValueOnce(agentA);
    render(
      <MemoryRouter initialEntries={['/feature-agents/agent-a/config']}>
        <Harness />
      </MemoryRouter>,
    );
    const persona = await screen.findByLabelText('Persona (system prompt)');
    fireEvent.change(persona, { target: { value: 'Edited persona' } });

    makeDeferred('save-a');
    updateFeatureAgent.mockImplementationOnce(() => deferreds['save-a'].promise);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save Config' })); });
    expect(updateFeatureAgent).toHaveBeenCalledWith('agent-a', expect.anything());

    await act(async () => { screen.getByText('go-b').click(); });
    await waitFor(() => expect(getFeatureAgent).toHaveBeenCalledWith('agent-b', { silent: true }));
    await act(async () => { deferreds['agent-b'].resolve({ id: 'agent-b', name: 'Agent Beta', appId: 'app2' }); });
    await waitFor(() => expect(screen.getByText('Agent Beta')).toBeInTheDocument());

    await act(async () => { deferreds['save-a'].resolve({ ...agentA, persona: 'Edited persona' }); });
    expect(screen.getByText('Agent Beta')).toBeInTheDocument();
    expect(screen.queryByText('Agent Alpha')).not.toBeInTheDocument();
  });

  it('does not resurrect the agent when a lifecycle response settles after it was deleted', async () => {
    render(
      <MemoryRouter initialEntries={['/feature-agents/agent-a/overview']}>
        <Harness />
      </MemoryRouter>,
    );
    await act(async () => {}); // the resource hook starts its read one microtask after mount
    await act(async () => { deferreds['agent-a'].resolve({ id: 'agent-a', name: 'Agent Alpha', appId: 'app1' }); });
    await waitFor(() => expect(screen.getByText('Agent Alpha')).toBeInTheDocument());

    makeDeferred('stop-a');
    stopFeatureAgent.mockImplementationOnce(() => deferreds['stop-a'].promise);
    let inFlight;
    await act(async () => { inFlight = overviewProps.current.onStop('agent-a'); });

    getFeatureAgent.mockImplementationOnce(() => Promise.reject(Object.assign(new Error('Feature agent not found'), { status: 404 })));
    const statusHandler = socket.on.mock.calls.find(([event]) => event === 'cos:feature-agent:status')[1];
    await act(async () => { statusHandler({ id: 'agent-a' }); });
    await waitFor(() => expect(screen.getByText('Feature agent not found')).toBeInTheDocument());

    await act(async () => {
      deferreds['stop-a'].resolve({ id: 'agent-a', name: 'Agent Alpha', appId: 'app1', status: 'stopped' });
      await inFlight;
    });
    expect(screen.getByText('Feature agent not found')).toBeInTheDocument();
    expect(screen.queryByText('Agent Alpha')).not.toBeInTheDocument();
  });

  it('still renders the agent under StrictMode (mount→cleanup→remount must not strand the mounted guard)', async () => {
    render(
      <StrictMode>
        <MemoryRouter initialEntries={['/feature-agents/agent-a/overview']}>
          <Harness />
        </MemoryRouter>
      </StrictMode>,
    );
    await act(async () => {}); // the resource hook starts its read one microtask after mount
    // StrictMode fires setup→cleanup→setup; resolve every fetch we saw.
    await act(async () => {
      for (const d of Object.values(deferreds)) d.resolve({ id: 'agent-a', name: 'Agent Alpha', appId: 'app1' });
    });
    // If the mounted guard were stuck false (non-StrictMode-safe pattern) the
    // result would be ignored and the spinner would hang forever.
    await waitFor(() => expect(screen.getByText('Agent Alpha')).toBeInTheDocument());
  });
});

describe('FeatureAgentDetail — RenderPracticeOffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    __resetRenderPracticeOfferCache();
    for (const k of Object.keys(deferreds)) delete deferreds[k];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows RenderPracticeOffer when currentAgentId is set and hides it once the run finishes', async () => {
    const runningAgent = { id: 'agent-a', name: 'Agent Alpha', appId: 'app1', currentAgentId: 'cos-agent-42' };
    getFeatureAgent.mockResolvedValueOnce(runningAgent);

    render(
      <MemoryRouter initialEntries={['/feature-agents/agent-a/overview']}>
        <Harness />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('link', { name: 'One-minute drill' })).toBeInTheDocument();
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    getFeatureAgent.mockResolvedValueOnce({ ...runningAgent, currentAgentId: null });
    const [, onComplete] = socket.on.mock.calls.find(([event]) => event === 'cos:feature-agent:run-complete');
    await act(async () => { onComplete({ id: 'agent-a' }); });
    await waitFor(() => expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull());
  });

  it('does not mount RenderPracticeOffer on the create route', async () => {
    render(
      <MemoryRouter initialEntries={['/feature-agents/create']}>
        <Routes>
          <Route path="/feature-agents/create" element={<FeatureAgentDetail />} />
        </Routes>
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();
  });
});
